import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {snapshot,repo,readJson,safePath,checks,makeEvidence,absent,decide,planPreview} from './evidence.mjs';
import {auditPng,auditVisual} from './png.mjs';
import {auditTemporal} from './temporal.mjs';
import {auditGeometry} from './geometry.mjs';

const usage='Usage: node .claude/skills/reel-director/tools/director-audit.mjs audit <workspace> | gate <workspace> <report.json> | preview-plan <workspace> <request.json>';
const result=(status,findings,measurements,coverage)=>({status,findings,measurements,coverage});
function native(snapshot) {
  const r=spawnSync(process.execPath,[path.join(repo,'dist/src/cli/reel.js'),'validate',safePath(snapshot.root,'project','directory'),'--config',path.join(repo,'engine.config.json'),'--json'],{cwd:repo,encoding:'utf8',timeout:12000,maxBuffer:1024*1024,shell:false});
  if(r.error||r.signal) return absent('NOT_RUN','NATIVE_UNAVAILABLE',r.error?.message??r.signal);
  let json;try{json=JSON.parse(r.stdout);}catch{return absent('NOT_RUN','NATIVE_INVALID_RESPONSE',`Reel validate produced no usable JSON (exit ${r.status}).`);}
  if(typeof json.ok!=='boolean'||!Array.isArray(json.issues)||!Number.isInteger(json.summary?.errors)) return absent('NOT_RUN','NATIVE_INVALID_RESPONSE','Reel validate response has no structural summary.');
  const findings=json.issues.map(i=>({code:String(i.code),severity:i.severity==='error'?'error':'warning',description:`${i.file??''}${i.pointer??''}: ${i.message}`}));
  const status=r.status===0&&json.ok&&json.summary.errors===0&&!findings.some(f=>f.severity==='error')?'PASS':'FAIL';
  if(status==='FAIL'&&!findings.some(f=>f.severity==='error')) findings.push({code:'NATIVE_FAILURE',severity:'error',description:`Native structural validator rejected the project (exit ${r.status}).`});
  return result(status,findings,[{name:'reel_validate_exit',value:r.status,unit:'exit code'},{name:'reel_validate_errors',value:json.summary.errors,unit:'issues'}],{inspected:1,total:1,method:'existing Reel validate --json',limitations:['Structural checks only; no previews, timing or production.']});
}
async function audit(s){
  const p=s.policy.checks, inputs=rel=>rel?readJson(s.root,rel):undefined;
  const png=()=>({directory:safePath(s.root,p.png.directory,'directory'),inventory:inputs(p.png.inventory),allowedRepeats:s.policy.allowedRepeats??[]});
  const validators={structure:()=>native(s),png:p.png&&(()=>auditPng(png())),visual:p.png&&p.visual&&(()=>auditVisual({...png(),subjectBoxes:inputs(p.visual.subjectBoxes)})),temporal:p.temporal&&(()=>auditTemporal({target:s.plan.target,probe:inputs(p.temporal.probe),nativeQc:inputs(p.temporal.nativeQc)})),geometry:p.geometry&&(()=>auditGeometry({fixture:inputs(p.geometry.fixture)}))};
  const evidence=[];
  for(const id of checks){
    const reason=s.policy.notApplicable?.[id];
    const r=reason?absent('NOT_APPLICABLE','POLICY_NOT_APPLICABLE',reason):validators[id]?await validators[id]():absent('NOT_RUN','INPUT_NOT_DECLARED','No applicable input was supplied for this validator.');
    evidence.push(makeEvidence(s,id,r));
  }
  if(snapshot(s.root).revisionDigest!==s.revisionDigest) throw new Error('Inputs changed during inspection; rerun against a stable revision');
  return {revisionDigest:s.revisionDigest,gates:Object.fromEntries(evidence.map(e=>[e.validator.id,e.status])),acceptance:decide(s,evidence),evidence};
}
const say=x=>process.stdout.write(JSON.stringify(x,null,2)+'\n');
try {
  const [op,workspace,rel,...extra]=process.argv.slice(2);
  if(op==='--help'&&!workspace)process.stdout.write(usage+'\n');
  else {
    if(!['audit','gate','preview-plan'].includes(op)||!workspace||extra.length||(op==='audit'?rel!==undefined:!rel))throw new Error(usage);
    const s=snapshot(workspace);
    const output=op==='audit'?await audit(s):op==='gate'?decide(s,readJson(s.root,rel,32*1024*1024).evidence):planPreview(s.plan,s.revisionDigest,readJson(s.root,rel),{root:path.resolve(repo),workspace:s.root});
    say(output); if((output.acceptance?.status??output.status)==='FAIL')process.exitCode=1;
  }
} catch(error) { process.stderr.write(`director-audit: ${error.message}\n`);process.exitCode=2; }
