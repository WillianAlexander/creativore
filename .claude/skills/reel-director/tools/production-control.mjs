import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawn,spawnSync} from 'node:child_process';
import {estimateTimeline} from '../../../../dist/src/timeline/estimate.js';
import {loadConfig} from '../../../../dist/src/config/config.js';
import {productionPaths} from '../../../../dist/src/production/stages.js';
import {loadVoiceTimeline} from '../../../../dist/src/voice/pipeline.js';
import {openLedger} from './attempt-ledger.mjs';
import {decisionBytes,trustedApprover,verifyDecision} from './production-decision.mjs';
import {classifyOutcome} from './production-outcome.mjs';

const repo=fs.realpathSync(fileURLToPath(new URL('../../../../',import.meta.url)));
const root=path.join(repo,'build','director');
const cli=path.join(repo,'dist','src','cli','reel.js');
const config=path.join(repo,'engine.config.json');
const files=['engine.config.json','engine.local.json','dist/src/cli/reel.js'];
const sha=x=>createHash('sha256').update(x).digest('hex');
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const json=file=>JSON.parse(fs.readFileSync(file,'utf8'));
const tell=record=>process.stdout.write(JSON.stringify(record,null,2)+'\n');
const env=Object.fromEntries(['HOME','PATH','TMPDIR','LANG','LC_ALL'].filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
class Block extends Error {}
const block=code=>{throw new Block(code);};
const nativeArgs=(op,project)=>[cli,op,project,'--config',config,'--json'];

function configureBrowserCache(value){
  if(!value)return;
  if(!path.isAbsolute(value))block('INVALID_BROWSER_CACHE');
  try {
    const resolved=fs.realpathSync(value);
    if(!fs.statSync(resolved).isDirectory())block('INVALID_BROWSER_CACHE');
    env.PLAYWRIGHT_BROWSERS_PATH=resolved;
  } catch {block('INVALID_BROWSER_CACHE');}
}

function resolveChromium(cfg){
  const cache=env.PLAYWRIGHT_BROWSERS_PATH;
  if(!cache)block('EXPLICIT_BROWSER_CACHE_REQUIRED');
  if(process.platform!=='darwin'||process.arch!=='arm64')block('UNSUPPORTED_BROWSER_PLATFORM');
  try {
    const playwright=path.join(cfg.lemo.path,'node_modules','playwright-core');
    const {version}=json(path.join(playwright,'package.json'));
    const expected=json(path.join(playwright,'browsers.json')).browsers.find(b=>b.name==='chromium-headless-shell').revision;
    if(!/^\d+$/.test(expected))block('INVALID_BROWSER_REVISION');
    const exe=path.join(cache,`chromium_headless_shell-${expected}`,'chrome-headless-shell-mac-arm64','chrome-headless-shell');
    const binary=fs.realpathSync(exe);
    if(binary!==exe||!fs.statSync(binary).isFile())block('INVALID_CHROMIUM_EXECUTABLE');
    fs.accessSync(binary,fs.constants.X_OK);
    env.PLAYWRIGHT_CHROME=binary; // Never inherit a caller-supplied executable override.
    return {path:binary,sha256:sha(fs.readFileSync(binary)),playwrightVersion:version,revision:expected};
  } catch(e){if(e instanceof Block)throw e;block('CHROMIUM_UNAVAILABLE');}
}

function inspect(op,project){
  const r=spawnSync(process.execPath,nativeArgs(op,project),{cwd:repo,env,encoding:'utf8',timeout:15000,maxBuffer:2**21});
  if(r.error||r.status!==0)block(op==='validate'?'VALIDATION_FAILED':'NATIVE_STATUS_FAILED');
  try{return JSON.parse(r.stdout);}catch{block('INVALID_NATIVE_EVIDENCE');}
}

function revision(dir){
  const inventory=[];
  let total=0;
  function walk(base){
    for(const name of fs.readdirSync(base).sort()){
      const file=path.join(base,name), info=fs.lstatSync(file);
      if(info.isDirectory())walk(file);
      else {
        if(!info.isFile()||info.nlink!==1||inventory.length>=5000||(total+=info.size)>2**29)block('UNSAFE_PROJECT_INPUT');
        inventory.push([path.relative(dir,file),sha(fs.readFileSync(file))]);
      }
    }
  }
  walk(dir);
  return sha(JSON.stringify(inventory));
}

function context(operation,target,budgetMs){
  const dir=path.resolve(target);
  if(!dir.startsWith(root+path.sep)||dir.startsWith(path.join(root,'.attempts')+path.sep)||fs.realpathSync(dir)!==dir)block('INVALID_PROJECT_PATH');
  const current=revision(dir);
  const engineInputs=files.map(file=>{
    const at=path.join(repo,file);
    try{return [file,sha(fs.readFileSync(at))];}catch(e){if(e.code==='ENOENT'&&file==='engine.local.json')return [file,null];throw e;}
  });
  const validation=inspect('validate',dir);
  const p=json(path.join(dir,'project.json'));
  if(validation.ok!==true||validation.project?.id!==p.id||!/^[a-z][a-z0-9-]{0,63}$/.test(p.id)||validation.summary?.errors!==0)block('INVALID_VALIDATION_EVIDENCE');
  const {width,height,fps}=p.output??{};
  if(![width,height,fps].every(n=>Number.isFinite(n)&&n>0))block('INVALID_OUTPUT_SCOPE');
  const cfg=loadConfig(config,{}), locations=productionPaths(cfg,dir,p.id);
  const nativeLock=path.join(locations.production,'lock.json');
  let timeline=estimateTimeline(p), prepared=null, chromium=null;
  if(operation==='run'){
    const status=inspect('status',dir);
    const lockPath=path.join(locations.production,'prepare.lock.json');
    if(status.project!==p.id||status.prepared!==true||status.complete||!fs.existsSync(lockPath)||!['validate','voice','stage'].every(id=>status.stages?.some(s=>s.id===id&&s.upToDate===true)))block('PREPARE_REQUIRED');
    const lock=fs.readFileSync(lockPath);
    const voice=loadVoiceTimeline(cfg,p);
    if(!voice.timeline||voice.timeline.source!=='voice')block('MEASURED_TIMELINE_REQUIRED');
    timeline=voice.timeline;
    prepared={lockSha256:sha(lock),timelineDigest:sha(JSON.stringify(timeline))};
    chromium=resolveChromium(cfg);
  }
  if(!Number.isFinite(timeline.dur)||timeline.dur<=0||revision(dir)!==current)block('STALE_OR_INVALID_PROJECT');
  const scope={contract:'director.operation-scope/v2',project:p.id,path:dir,revision:current,operation,budgetMs,
    output:{width,height,fps},timing:{source:timeline.source,seconds:timeline.dur},validationDigest:sha(JSON.stringify(validation)),engineInputs,prepared,
    environment:{platform:process.platform,arch:process.arch,node:{path:fs.realpathSync(process.execPath),version:process.version},
      variablesDigest:sha(JSON.stringify(env)),chromium},
    ...(env.PLAYWRIGHT_BROWSERS_PATH?{playwrightBrowsersPath:env.PLAYWRIGHT_BROWSERS_PATH}:{})};
  return {scope,validation,nativeLock};
}

const attemptDirectory=path.join(root,'.attempts');
const hasEntry=file=>{try{fs.lstatSync(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}};
const noLock=file=>{if(hasEntry(file))block('NATIVE_LOCK_PRESENT');};

function legacyMarkers(project){
  if(!hasEntry(attemptDirectory))return [];
  if(fs.realpathSync(attemptDirectory)!==attemptDirectory)block('INVALID_ATTEMPT_DIR');
  return fs.readdirSync(attemptDirectory).filter(name=>name.endsWith('.json')).sort().flatMap(name=>{
    const file=path.join(attemptDirectory,name);
    if(!fs.lstatSync(file).isFile())block('INVALID_LEGACY_HISTORY');
    const scope=json(file);
    if(scope.contract!=='director.operation-scope/v1'||name!==sha(JSON.stringify([scope.project,scope.revision,scope.operation]))+'.json')block('INVALID_LEGACY_HISTORY');
    return scope.project===project?[scope]:[];
  });
}

function approved(expected,envelope){
  let key;
  try{key=trustedApprover();}catch(e){if(e.code==='ENOENT')block('APPROVER_NOT_CONFIGURED');throw e;}
  return verifyDecision(expected,envelope,key);
}

async function launch({operation,project,path:dir,budgetMs},nativeLock){
  const t=performance.now(), child=spawn(process.execPath,nativeArgs(operation,dir),{cwd:repo,env,stdio:['ignore','pipe','inherit']});
  let expired=false,hard,bytes=0;const chunks=[];
  child.stdout.on('data',chunk=>{
    bytes+=chunk.length;if(bytes<=2**21)chunks.push(chunk);
    process.stdout.write(chunk);
  });
  const deadline=setTimeout(()=>{
    expired=true;child.kill('SIGINT');hard=setTimeout(()=>child.kill('SIGKILL'),5000);
  },budgetMs);
  try {
    const {code,signal}=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
    let report;try{if(bytes<=2**21)report=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{/* no attributable terminal result */}
    const result=classifyOutcome({operation,project,code,signal,expired,report,activeLock:hasEntry(nativeLock),elapsedMs:Math.round(performance.now()-t)});
    if(expired)process.stderr.write('Execution budget exceeded; termination is unconfirmed.\n');
    if(result.state==='UNKNOWN'&&code===0&&!expired)process.stderr.write('Native terminal outcome is unconfirmed.\n');
    return {result,exitCode:expired?124:result.state==='UNKNOWN'&&code===0?2:code??1};
  } finally {clearTimeout(deadline);clearTimeout(hard);}
}

function reviewLegacy(operation,target,decisionPath){
  const dir=path.resolve(target);
  if(!dir.startsWith(root+path.sep)||fs.realpathSync(dir)!==dir)block('INVALID_PROJECT_PATH');
  const {id:project}=json(path.join(dir,'project.json')), current=revision(dir);
  const ledger=openLedger(path.join(attemptDirectory,'v2'),project);
  const scope=legacyMarkers(project).find(s=>s.path===dir&&s.operation===operation&&s.revision===current);
  if(!scope)block('LEGACY_MARKER_NOT_FOUND');
  if(!scope.engineInputs?.every(([file,digest])=>files.includes(file)&&
    (digest===null?!hasEntry(path.join(repo,file)):sha(fs.readFileSync(path.join(repo,file)))===digest)))block('LEGACY_ENGINE_CHANGED');
  const nativeLock=path.join(productionPaths(loadConfig(config,{}),dir,project).production,'lock.json');
  noLock(nativeLock);
  const envelope=json(path.resolve(decisionPath)), {evidenceDigest,result}=envelope?.payload??{};
  if(!hex(evidenceDigest)||!result||!['FAILED','SUCCEEDED','CANCELLED'].includes(result.state))block('INVALID_LEGACY_REVIEW');
  const approval=approved({contract:'director.legacy-review/v1',decision:'review-terminal',scope,evidenceDigest,result},envelope);
  const row=ledger.reconcileLegacy(scope,result,approval,()=>noLock(nativeLock));
  tell({status:'LEGACY_REVIEW_RECORDED',id:row.id});
}

try {
  const [command,operation,target,budget,decisionPath,...extra]=process.argv.slice(2);
  if(!['request','apply','review-legacy'].includes(command)||!['prepare','run'].includes(operation)||!target||extra.length)block('USAGE');
  if(command==='review-legacy'){
    if(!budget||decisionPath)block('USAGE');
    reviewLegacy(operation,target,budget);
  } else {
    if(command==='apply'&&(!decisionPath||hex(decisionPath)))block('APPROVAL_REQUIRED');
    if(command==='request'&&decisionPath!==undefined)block('USAGE');
    if(!/^\d+$/.test(budget??'')||Number(budget)<1000||Number(budget)>1800000)block('INVALID_BUDGET');
    configureBrowserCache(process.env.PLAYWRIGHT_BROWSERS_PATH);
    const {scope,validation,nativeLock}=context(operation,target,Number(budget));
    const ledger=openLedger(path.join(attemptDirectory,'v2'),scope.project), legacy=legacyMarkers(scope.project);
    noLock(nativeLock);
    const attempt=ledger.plan(scope,legacy);
    const payload={contract:'director.operation-approval/v1',decision:'approve',scope,attempt,
      reviewedCancellation:attempt.cancellationReview};
    if(command==='request')tell({status:'AUTHORIZATION_REQUIRED',scope,validation,attempt,signingPayload:payload,binding:sha(decisionBytes(payload))});
    else {
      const approval=approved(payload,json(path.resolve(decisionPath)));
      const started=ledger.reserve(scope,attempt,{...approval,planId:attempt.id,cancellationReview:payload.reviewedCancellation},legacy,()=>{
        noLock(nativeLock);
        const checked=context(operation,target,Number(budget));
        if(JSON.stringify(checked.scope)!==JSON.stringify(scope)||checked.nativeLock!==nativeLock)block('APPROVAL_MISMATCH');
        noLock(nativeLock);
      });
      let outcome;
      try{outcome=await launch(scope,nativeLock);}
      catch{outcome={exitCode:2,result:{state:'UNKNOWN',code:null,signal:null,reason:'NATIVE_LAUNCH_UNCONFIRMED'}};}
      ledger.finish(started.id,outcome.result);
      process.exitCode=outcome.exitCode;
    }
  }
} catch(e){tell({status:'BLOCKED',code:e instanceof Block||/^[A-Z][A-Z_]+$/.test(e.message)?e.message:'LOCAL_INPUT_OR_LAUNCH_ERROR'});process.exitCode=2;}
