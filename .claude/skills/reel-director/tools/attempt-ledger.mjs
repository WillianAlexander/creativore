import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=code=>{throw new Error(code);};
const validScope=s=>s&&typeof s.revision==='string'&&s.revision&&typeof s.operation==='string'&&s.operation;
const validResult=r=>r&&['FAILED','SUCCEEDED','CANCELLED','UNKNOWN'].includes(r.state)&&
  (r.code===null||Number.isInteger(r.code))&&typeof r.reason==='string'&&r.reason.length>0&&
  (r.state!=='FAILED'||r.code>0)&&(r.state!=='SUCCEEDED'||r.code===0);
const exists=file=>{try{fs.lstatSync(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const json=file=>{if(!fs.lstatSync(file).isFile())fail('MALFORMED_HISTORY');return JSON.parse(fs.readFileSync(file,'utf8'));};

export function openLedger(directory,project){
  if(!directory||!(/^[a-z][a-z0-9-]{0,63}$/).test(project))fail('INVALID_LEDGER');
  const root=path.resolve(directory,project), records=path.join(root,'records'), lease=path.join(root,'active.lock');
  const read=()=>{
    if(!exists(records))return [];
    if(fs.realpathSync(records)!==records)fail('MALFORMED_HISTORY');
    const attempts=new Map(), rows=[];
    for(const name of fs.readdirSync(records).sort()){
      if(name!==String(rows.length).padStart(12,'0')+'.json')fail('MALFORMED_HISTORY');
      let row;try{row=json(path.join(records,name));}catch{fail('MALFORMED_HISTORY');}
      if(!row||!(/^[a-f0-9]{64}$/).test(row.id)||!validScope(row.scope)||row.scope.project!==project)fail('MALFORMED_HISTORY');
      const start=attempts.get(row.id);
      if(row.type==='START'){
        if(start||row.previous!==null&&!attempts.has(row.previous))fail('MALFORMED_HISTORY');
        attempts.set(row.id,row);
      }else if(row.type==='TERMINAL'){
        if(start?.type!=='START'||digest(start.scope)!==digest(row.scope)||!validResult(row.result))fail('MALFORMED_HISTORY');
        attempts.set(row.id,row);
      }else if(row.type==='LEGACY'){
        if(start||!validResult(row.result)||row.result.state==='UNKNOWN'||row.id!==digest({legacy:row.scope}))fail('MALFORMED_HISTORY');
        attempts.set(row.id,row);
      }else fail('MALFORMED_HISTORY');
      rows.push(row);
    }
    return rows;
  };
  const syncDirectory=dir=>{
    const fd=fs.openSync(dir,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  };
  const exclusive=(file,data)=>{
    const fd=fs.openSync(file,'wx',0o600);
    try{fs.writeFileSync(fd,JSON.stringify(data)+'\n');fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    syncDirectory(path.dirname(file));
  };
  const append=(row,index)=>exclusive(path.join(records,String(index).padStart(12,'0')+'.json'),row);
  const lock=()=>{
    fs.mkdirSync(records,{recursive:true,mode:0o700});
    if(fs.realpathSync(records)!==records)fail('MALFORMED_HISTORY');
    // Persist the new directory chain before admitting an operation.
    for(const dir of [path.dirname(path.dirname(directory)),path.dirname(directory),directory,root])syncDirectory(dir);
    try{exclusive(lease,{pid:process.pid});}catch(e){if(e.code==='EEXIST')fail('LEASE_HELD');throw e;}
  };
  const checkScope=s=>{if(!validScope(s)||s.project!==project)fail('INVALID_SCOPE');};
  const compute=(scope,legacy,rows)=>{
    checkScope(scope);
    for(const old of legacy){
      checkScope(old);
      if(!rows.some(r=>r.type==='LEGACY'&&r.id===digest({legacy:old})))fail('LEGACY_REVIEW_REQUIRED');
    }
    const terminal=rows.filter(r=>r.type!=='START');
    if(terminal.some(r=>r.result.state==='UNKNOWN')||rows.some(r=>r.type==='START'&&!terminal.some(t=>t.id===r.id)))fail('PRIOR_UNRESOLVED');
    const chain=terminal.filter(r=>r.scope.operation===scope.operation);
    if(chain.some(r=>r.scope.revision===scope.revision&&r.result.state==='SUCCEEDED'))fail('REVISION_SUCCEEDED');
    const prior=chain.at(-1),previous=prior?.id??null,previousResultDigest=prior?digest(prior.result):null;
    const cancellationReview=prior?.result.state==='CANCELLED'?previousResultDigest:null;
    return {id:digest({scope,previous,previousResultDigest,index:rows.length}),previous,previousResultDigest,cancellationReview};
  };
  const plan=(scope,legacy=[])=>{
    if(exists(lease))fail('LEASE_HELD');
    return compute(scope,legacy,read());
  };
  const reserve=(scope,expected,approval,legacy=[],checkNative=()=>{})=>{
    lock();let starting=false;
    try{
      const rows=read(), current=compute(scope,legacy,rows);
      if(!expected||digest(expected)!==digest(current))fail('PLAN_CHANGED');
      if(approval?.planId!==current.id||typeof approval.signature!=='string'||!approval.signature)fail('APPROVAL_REQUIRED');
      if(current.cancellationReview!==null&&approval.cancellationReview!==current.cancellationReview)fail('CANCELLATION_REVIEW_REQUIRED');
      checkNative();
      starting=true; // Fail closed if writing a start produced ambiguous evidence.
      append({type:'START',...current,scope,approval},rows.length);
      return current;
    }catch(e){if(!starting)fs.unlinkSync(lease);throw e;}
  };
  const finish=(id,result)=>{
    if(!validResult(result))fail('INVALID_RESULT');
    const rows=read(),start=rows.at(-1);
    if(rows.some(r=>r.type==='TERMINAL'&&r.id===id))fail('ALREADY_FINISHED');
    if(start?.type!=='START'||start.id!==id||json(lease).pid!==process.pid)fail('LEASE_MISMATCH');
    append({type:'TERMINAL',id,scope:start.scope,result},rows.length);
    fs.unlinkSync(lease);
  };
  const reconcileLegacy=(legacyScope,result,reviewProof,checkNative=()=>{})=>{
    checkScope(legacyScope);
    if(!validResult(result)||result.state==='UNKNOWN'||typeof reviewProof?.signature!=='string')fail('REVIEW_PROOF_REQUIRED');
    lock();let writing=false;
    try{
      const rows=read(),id=digest({legacy:legacyScope});
      if(rows.some(r=>r.id===id))fail('ALREADY_REVIEWED');
      checkNative();writing=true;
      append({type:'LEGACY',id,scope:legacyScope,result,reviewProof},rows.length);
      fs.unlinkSync(lease);return {id};
    }catch(e){if(!writing)fs.unlinkSync(lease);throw e;}
  };
  return {plan,reserve,finish,reconcileLegacy};
}
