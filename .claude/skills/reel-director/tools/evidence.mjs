import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import Ajv from 'ajv';

export const checks = Object.freeze(['structure','png','visual','temporal','geometry']);
export const version = '1.0.0';
export const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const sha = data => createHash('sha256').update(data).digest('hex');
const ajv = new Ajv({strict:true});
const schema = name => ajv.compile(JSON.parse(fs.readFileSync(new URL(`../assets/${name}.schema.json`,import.meta.url))));
const validatePlan = schema('director.plan'), validatePolicy = schema('director.audit-plan'), validateEvidence = schema('director.evidence');
const fail = reason => { throw new Error(reason); };
const maxFile = 64 * 1024 * 1024, maxInputs = 5000, maxBytes = 4 * 1024 * 1024 * 1024;
export function safePath(root, rel, type='file') {
  if (typeof rel!=='string' || rel.split('/').some(x=>!x||x==='.'||x==='..') || rel.includes('\\') || /[\u0000-\u001f:]/.test(rel)) fail(`Unsafe relative path: ${JSON.stringify(rel)}`);
  const absolute=path.join(root,rel);
  if (!absolute.startsWith(root+path.sep) || fs.realpathSync(absolute)!==absolute) fail(`Outside workspace or symlink: ${rel}`);
  const st=fs.lstatSync(absolute);
  if (!(type==='file'?st.isFile():st.isDirectory())) fail(`Unexpected file type: ${rel}`);
  return absolute;
}
export function readJson(root, rel, max=8*1024*1024) {
  const file=safePath(root,rel);
  if (fs.statSync(file).size>max) fail(`JSON too large: ${rel}`);
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
function assertSchema(validate,obj,label) { if(!validate(obj)) fail(`${label}: ${ajv.errorsText(validate.errors)}`); }

export function snapshot(workspace) {
  const root=path.resolve(workspace);
  if (fs.realpathSync(root)!==root || !fs.lstatSync(root).isDirectory()) fail('Workspace must be a real directory');
  const plan=readJson(root,'plan.json'), policy=readJson(root,'audit-plan.json');
  assertSchema(validatePlan,plan,'Invalid plan'); assertSchema(validatePolicy,policy,'Invalid audit plan');
  if (sha(fs.readFileSync(safePath(root,'plan.json')))!==policy.planSha256) fail('Audit plan does not bind these plan bytes');
  let cursor=0; const shots=new Set();
  for(const s of plan.storyboard){if(shots.has(s.id)||s.fromFrame!==cursor||s.toFrameExclusive<=cursor) fail('Non-contiguous or duplicate storyboard');shots.add(s.id);cursor=s.toFrameExclusive;}
  if(cursor!==plan.target.frames) fail('Storyboard does not span target');
  for(const id of Object.keys(policy.notApplicable??{})) if(id==='structure'||policy.required.includes(id)||Object.hasOwn(policy.checks,id)) fail(`Conflicting applicability: ${id}`);
  if(policy.allowedRepeats?.length&&!policy.checks.png) fail('Repeat allowance requires a declared PNG inventory');
  const refs=new Map(); let total=0;
  function include(rel,relation='evaluated-input',contract) {
    if(refs.has(rel)){if(relation==='native-evidence') refs.set(rel,{...refs.get(rel),relation,...(contract?{contract}:{})});return;}
    const absolute=safePath(root,rel), size=fs.statSync(absolute).size;
    if(refs.size>=maxInputs||size>maxFile||(total+=size)>maxBytes) fail('Revision input limit exceeded');
    refs.set(rel,{path:rel,sha256:sha(fs.readFileSync(absolute)),relation,...(contract?{contract}:{})});
  }
  let entries=0;
  function scan(rel,depth=0) {
    if(depth>16) fail('Revision directory depth limit exceeded');
    const dir=fs.opendirSync(safePath(root,rel,'directory'));
    try {for(let entry; (entry=dir.readSync())!==null;){
      if(++entries>maxInputs) fail('Revision entry limit exceeded');
      const item=`${rel}/${entry.name}`;
      if(entry.isDirectory()) scan(item,depth+1); else include(item);
    }} finally {dir.closeSync();}
  }
  include('plan.json'); include('audit-plan.json'); scan('project');
  const p=policy.checks;
  if(p.png){include(p.png.inventory);scan(p.png.directory); const inventory=readJson(root,p.png.inventory);
    let end=-1;for(const range of policy.allowedRepeats??[]){if(range.fromFrame<=end||range.toFrame<=range.fromFrame||range.fromFrame<inventory.firstFrame||range.toFrame>inventory.lastFrame)fail('Repeat intervals must be sorted, disjoint and within the inventory');end=range.toFrame;}
  }
  if(p.visual?.subjectBoxes) include(p.visual.subjectBoxes);
  if(p.temporal){include(p.temporal.probe);if(p.temporal.nativeQc)include(p.temporal.nativeQc,'native-evidence','reel.finalqc/v1');}
  if(p.geometry)include(p.geometry.fixture);
  const project=readJson(root,'project/project.json'), scenes=readJson(root,'project/scenes.json');
  if(project.id!==plan.projectId||scenes.project!==plan.projectId||!['width','height','fps'].every(k=>project.output?.[k]===plan.target[k])) fail('Plan and project identity/profile differ');
  const artifacts=[...refs.values()].sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  return {root,plan,policy,artifacts,revisionDigest:sha(JSON.stringify(artifacts))};
}
function referencesFor(s,id){
  const p=s.policy.checks;
  const paths={structure:['project'],png:[p.png?.directory,p.png?.inventory],visual:[p.png?.directory,p.png?.inventory,p.visual?.subjectBoxes],temporal:[p.temporal?.probe,p.temporal?.nativeQc],geometry:[p.geometry?.fixture]}[id];
  return s.artifacts.filter(a=>paths.some(r=>r&&(a.path===r||a.path.startsWith(r+'/'))));
}
export function makeEvidence(s,id,result) {
  const data={contract:'director.evidence/v1',projectId:s.plan.projectId,revision:s.plan.revision,revisionDigest:s.revisionDigest,validator:{id,version},...result,artifacts:referencesFor(s,id)};
  assertSchema(validateEvidence,data,'Invalid evidence');
  if(data.coverage.inspected>data.coverage.total) fail('Invalid coverage');
  return data;
}
export const absent=(status,code,description)=>({status,findings:[{code,severity:status==='FAIL'?'error':'info',description}],measurements:[],coverage:{inspected:0,total:0,method:'not evaluated',limitations:[description]}});

export function decide(s,evidence) {
  if(!Array.isArray(evidence)||evidence.length>checks.length) fail('Expected bounded evidence array');
  const gates=Object.fromEntries(checks.map(k=>[k,'NOT_RUN']));const seen=new Set();const stale=[];
  const refs=new Map(s.artifacts.map(a=>[a.path,a.sha256]));
  for(const e of evidence){
    assertSchema(validateEvidence,e,'Invalid evidence');
    const id=e.validator.id;
    if(!checks.includes(id)||seen.has(id)) fail(`Unknown or duplicate validator: ${id}`);
    seen.add(id);
    if(e.projectId!==s.plan.projectId||e.revision!==s.plan.revision||e.revisionDigest!==s.revisionDigest||e.validator.version!==version||e.artifacts.some(a=>refs.get(a.path)!==a.sha256)){stale.push(id);continue;}
    const expected=referencesFor(s,id), tagged=new Map(e.artifacts.map(a=>[a.path,a]));
    if(tagged.size!==expected.length||e.artifacts.length!==tagged.size||expected.some(a=>tagged.get(a.path)?.relation!==a.relation||tagged.get(a.path)?.contract!==a.contract))fail(`Incomplete ${id} artifact references`);
    if(e.coverage.inspected>e.coverage.total||e.status==='PASS'&&(e.coverage.inspected<1||!expected.length||e.findings.some(f=>f.severity==='error')))fail(`Contradictory ${id} evidence`);
    if(e.status==='NOT_APPLICABLE'&&!Object.hasOwn(s.policy.notApplicable??{},id))fail(`Applicability not declared for ${id}`);
    gates[id]=e.status;
  }
  const blockers=checks.filter(id=>gates[id]==='FAIL'||s.policy.required.includes(id)&&gates[id]!=='PASS');
  return {status:blockers.length?'FAIL':'PASS',humanApproval:'REQUIRED',gates,blockers,stale};
}

export function planPreview(plan,digest,req,{root,workspace}={}) {
  const violations=[];const {width,height,fps,frames}=plan.target;
  if(req?.revisionDigest!==digest) violations.push('revision digest mismatch');
  if(width>640||height>360) violations.push('native project exceeds 640×360; preview has no resolution override');
  if(!Array.isArray(req?.times)||req.times.length<1||req.times.length>6||req.times.some((t,i)=>!Number.isFinite(t)||t<0||t>=frames/fps||(i>0&&t<=req.times[i-1]))) violations.push('expected 1–6 unique ordered times within target');
  if(!Number.isInteger(req?.timeoutMs)||req.timeoutMs<1||req.timeoutMs>120000) violations.push('wall-time budget must be 1–120000 ms');
  if(typeof req?.output!=='string'||!/^build\/director\/previews\/[a-z][a-z0-9-]{0,63}$/.test(req.output)) violations.push('output must be a fresh child of build/director/previews');
  if(root&&workspace){
    try {
      const allowed=safePath(root,'build/director','directory');
      if(!workspace.startsWith(allowed+path.sep))fail('preview project workspace must be inside the real build/director root');
      if(!violations.length){
        const parent=path.join(root,'build/director/previews');
        if(fs.existsSync(parent))safePath(root,'build/director/previews','directory');
        else {try{fs.lstatSync(parent);fail('preview parent is not a real directory');}catch(e){if(e.code!=='ENOENT')throw e;}}
        try{fs.lstatSync(path.join(root,req.output));fail('preview destination already exists');}catch(e){if(e.code!=='ENOENT')throw e;}
      }
    }catch(e){violations.push(e.message);}
  }
  return {status:violations.length?'FAIL':'NOT_RUN',revisionDigest:digest,violations,humanApproval:'REQUIRED',executed:false,limits:{width:640,height:360,frames:6,timeoutMs:120000},note:'Policy only. Native --out directs stills, not stage; a trusted isolated build path and process-tree timeout are required before any future authorized invocation.'};
}