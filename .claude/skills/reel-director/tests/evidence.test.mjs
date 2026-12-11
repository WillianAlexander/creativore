import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const cli=fileURLToPath(new URL('../tools/director-audit.mjs',import.meta.url));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value)+'\n');
function fixture(t,required=['structure']) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'reel-director-audit-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target={width:320,height:180,fps:24,frames:72};
  const plan={contract:'director.plan/v1',projectId:'sample',revision:1,brief:'A title card',title:'Sample',language:'en',target,storyboard:[{id:'clip',fromFrame:0,toFrameExclusive:72,visual:'Title',narration:'',route:'template',template:'explainer.title@1.0.0'}]};
  const planFile=path.join(root,'plan.json'); write(planFile,plan);
  const policy={contract:'director.audit-plan/v1',planSha256:hash(fs.readFileSync(planFile)),required,checks:{}};
  write(path.join(root,'audit-plan.json'),policy);
  fs.mkdirSync(path.join(root,'project'));
  write(path.join(root,'project/project.json'),{contract:'reel.project/v1',id:'sample',title:'Sample',language:'en',output:{width:320,height:180,fps:24},theme:'neutral',voice:{provider:'kokoro',voice:'af_heart',lang:'en-us'},music:{preset:'none'},sections:[{id:'clip',title:'Sample',duration:3}],narration:[],assets:[]});
  write(path.join(root,'project/scenes.json'),{contract:'reel.scenes/v1',project:'sample',scenes:[{id:'clip',section:'clip',template:'explainer.title@1.0.0',params:{title:'Sample'}}]});
  return {root,plan,policy};
}
function run(...args){const r=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:20000});return {exit:r.status,stdout:r.stdout,stderr:r.stderr};}
function output(r){assert.equal(r.stderr,'');return JSON.parse(r.stdout);}

test('required NOT_RUN blocks even with native structural PASS',t=>{
  const {root}=fixture(t,['structure','geometry']);const r=run('audit',root);assert.equal(r.exit,1,r.stderr);
  const report=output(r); assert.equal(report.gates.structure,'PASS');assert.equal(report.gates.geometry,'NOT_RUN');assert.equal(report.acceptance.status,'FAIL');assert.equal(report.acceptance.humanApproval,'REQUIRED');assert.equal(fs.existsSync(path.join(root,'report.json')),false);
});

test('old evidence is stale after a revision change and cannot be reused',t=>{
  const {root,plan,policy}=fixture(t);const r=run('audit',root);assert.equal(r.exit,0,r.stderr||r.stdout);const report=output(r);assert.equal(report.acceptance.status,'PASS');assert.equal(report.acceptance.humanApproval,'REQUIRED');
  write(path.join(root,'report.json'),report);const unchanged=fs.readFileSync(path.join(root,'report.json'));const valid=run('gate',root,'report.json');assert.equal(valid.exit,0);assert.equal(output(valid).status,'PASS');
  plan.revision=2;write(path.join(root,'plan.json'),plan);policy.planSha256=hash(fs.readFileSync(path.join(root,'plan.json')));write(path.join(root,'audit-plan.json'),policy);
  const stale=run('gate',root,'report.json');assert.equal(stale.exit,1);assert.equal(output(stale).gates.structure,'NOT_RUN');assert.deepEqual(fs.readFileSync(path.join(root,'report.json')),unchanged);
});

test('public audit binds Orbit timing and green native QC to a failing gate',t=>{
  const {root,plan,policy}=fixture(t,['structure','temporal']);
  plan.target.frames=240; plan.storyboard[0].toFrameExclusive=240;const planFile=path.join(root,'plan.json');write(planFile,plan);
  const orbit=JSON.parse(fs.readFileSync(new URL('./fixtures/orbit-temporal.json',import.meta.url)));
  write(path.join(root,'probe.json'),orbit.probe);write(path.join(root,'qc.json'),{contract:'reel.finalqc/v1',ok:true});
  policy.planSha256=hash(fs.readFileSync(planFile)); policy.checks.temporal={probe:'probe.json',nativeQc:'qc.json'};write(path.join(root,'audit-plan.json'),policy);
  const r=run('audit',root);assert.equal(r.exit,1,r.stderr);const doc=output(r);assert.equal(doc.gates.temporal,'FAIL');
  const e=doc.evidence.find(v=>v.validator.id==='temporal');assert.ok(e.artifacts.some(a=>a.path==='qc.json'&&a.relation==='native-evidence'&&a.sha256===hash(fs.readFileSync(path.join(root,'qc.json')))));
  assert.equal(e.measurements.find(m=>m.name==='audio_duration').value,'217/20');
});

test('audit rejects an out-of-scope symlink without writing a report',t=>{
  const {root,policy}=fixture(t,['structure','temporal']);const original=fs.readFileSync(path.join(root,'plan.json'));
  policy.checks.temporal={probe:'link.json'};write(path.join(root,'audit-plan.json'),policy);
  fs.symlinkSync(fileURLToPath(new URL('./fixtures/orbit-temporal.json',import.meta.url)),path.join(root,'link.json'));
  const r=run('audit',root);assert.equal(r.exit,2);assert.equal(r.stdout,'');assert.match(r.stderr,/Outside workspace or symlink/);assert.deepEqual(fs.readFileSync(path.join(root,'plan.json')),original);
});

test('preview preflight rejects oversized or stale scope without rendering',async t=>{
  const {plan}=fixture(t);const {planPreview}=await import('../tools/evidence.mjs');const digest='a'.repeat(64);
  const request={revisionDigest:digest,times:[0,1],timeoutMs:30000,output:'build/director/previews/sample-r1'};
  assert.equal(planPreview(plan,digest,request).status,'NOT_RUN');
  assert.equal(planPreview({...plan,target:{...plan.target,width:1280}},digest,request).status,'FAIL');
  assert.equal(planPreview(plan,digest,{...request,times:[0,.2,.4,.6,.8,1,1.2]}).status,'FAIL');
  assert.equal(planPreview(plan,digest,{...request,timeoutMs:120001}).status,'FAIL');
  assert.equal(planPreview(plan,digest,{...request,output:'build/director/previews/../x'}).status,'FAIL');
  assert.equal(planPreview(plan,digest,{...request,revisionDigest:'b'.repeat(64)}).status,'FAIL');
});