import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {generateKeyPairSync,sign} from 'node:crypto';
import {openLedger} from '../tools/attempt-ledger.mjs';
import {decisionBytes,verifyDecision} from '../tools/production-decision.mjs';

const setup=()=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'attempt-ledger-')));return {dir,ledger:openLedger(dir,'demo')};};
const scope=(revision='r1')=>({project:'demo',revision,operation:'render',config:{quality:1}});
const approval=plan=>({planId:plan.id,signature:'external-signature'});
test('failed attempt links deterministic subsequent plan and preserves immutable history',()=>{
 const {dir,ledger}=setup(); try {
  const s=scope(), p=ledger.plan(s); assert.equal(p.id,ledger.plan(s).id);
  const a=ledger.reserve(s,p,approval(p)); ledger.finish(a.id,{state:'FAILED',code:1,reason:'test'});
  const disk=path.join(dir,'demo','records');
  const prior=fs.readdirSync(disk).sort().map(file=>fs.readFileSync(path.join(disk,file),'utf8'));
  const next=ledger.plan(s); assert.equal(next.previous,a.id); assert.ok(next.previousResultDigest);
  assert.throws(()=>ledger.reserve(s,p,approval(p)),{message:'PLAN_CHANGED'});
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  const payload={scope:s,attempt:next,decision:'approve'}, signature=sign(null,decisionBytes(payload),privateKey).toString('base64');
  const signed=verifyDecision(payload,{payload,signature},publicKey);
  const retry=ledger.reserve(s,next,{...signed,planId:next.id});assert.notEqual(retry.id,a.id);
  ledger.finish(retry.id,{state:'SUCCEEDED',code:0,reason:'completed'});
  assert.throws(()=>ledger.plan(s),{message:'REVISION_SUCCEEDED'});
  const after=fs.readdirSync(disk).sort();assert.equal(after.length,4);
  assert.deepEqual(after.slice(0,2).map(file=>fs.readFileSync(path.join(disk,file),'utf8')),prior);
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('success blocks same revision and unknown blocks later revisions',()=>{
 const {dir,ledger}=setup(); try {
  const s=scope(),p=ledger.plan(s),a=ledger.reserve(s,p,approval(p)); ledger.finish(a.id,{state:'SUCCEEDED',code:0,reason:'ok'});
  assert.throws(()=>ledger.plan(s),{message:'REVISION_SUCCEEDED'});
  const s2=scope('r2'),p2=ledger.plan(s2),a2=ledger.reserve(s2,p2,approval(p2));
  assert.throws(()=>ledger.plan(scope('r3')),{message:'LEASE_HELD'});
  ledger.finish(a2.id,{state:'UNKNOWN',code:null,reason:'interrupted'});
  assert.throws(()=>ledger.plan(scope('r3')),{message:'PRIOR_UNRESOLVED'});
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('reservation requires approval, lease blocks duplicates and terminal releases it',()=>{
 const {dir,ledger}=setup(); try {
  const s=scope(),p=ledger.plan(s); assert.throws(()=>ledger.reserve(s,p),{message:'APPROVAL_REQUIRED'});
  const a=ledger.reserve(s,p,approval(p)); assert.throws(()=>ledger.reserve(s,p,approval(p)),{message:'LEASE_HELD'});
  ledger.finish(a.id,{state:'FAILED',code:1,reason:'x'}); assert.throws(()=>ledger.finish(a.id,{state:'FAILED',code:1,reason:'x'}),{message:'ALREADY_FINISHED'});
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('cancelled result requires review bound to previous result',()=>{
 const {dir,ledger}=setup(); try {
  const s=scope(),p=ledger.plan(s),a=ledger.reserve(s,p,approval(p)); ledger.finish(a.id,{state:'CANCELLED',code:null,reason:'stopped'});
  const next=ledger.plan(scope('r2')); assert.throws(()=>ledger.reserve(scope('r2'),next,approval(next)),{message:'CANCELLATION_REVIEW_REQUIRED'});
  ledger.reserve(scope('r2'),next,{...approval(next),cancellationReview:next.previousResultDigest});
 } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});


test('two competing processes can reserve only one attempt',async t=>{
  const {dir,ledger}=setup();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const s=scope(), p=ledger.plan(s), module=new URL('../tools/attempt-ledger.mjs',import.meta.url).href;
  const script=`import {openLedger} from ${JSON.stringify(module)};
    const [dir,s,p]=process.argv.slice(1);const scope=JSON.parse(s),plan=JSON.parse(p);
    try { openLedger(dir,'demo').reserve(scope,plan,{planId:plan.id,signature:'test'}); console.log('reserved'); }
    catch(e){ console.error(e.message);process.exitCode=2; }`;
  const launch=()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--input-type=module','-e',script,dir,JSON.stringify(s),JSON.stringify(p)]);
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));
  });
  const result=await Promise.all([launch(),launch()]);
  assert.deepEqual(result.sort((a,b)=>a.code-b.code),[{code:0,stdout:'reserved\n',stderr:''},{code:2,stdout:'',stderr:'LEASE_HELD\n'}]);
  assert.equal(fs.readdirSync(path.join(dir,'demo','records')).length,1);
  assert.throws(()=>ledger.plan(s),{message:'LEASE_HELD'});
});

test('legacy marker remains unknown until a separate reviewed terminal record is appended',t=>{
  const {dir,ledger}=setup();t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const old={...scope(),contract:'director.operation-scope/v1'}, now={...scope(),config:{quality:2}};
  const file=path.join(dir,'legacy.json');fs.writeFileSync(file,JSON.stringify(old));
  const prior=fs.readFileSync(file,'utf8');
  assert.throws(()=>ledger.plan(now,[old]),{message:'LEGACY_REVIEW_REQUIRED'});
  assert.throws(()=>ledger.reconcileLegacy(old,{state:'UNKNOWN',code:null,reason:'no proof'},{signature:'test'}),{message:'REVIEW_PROOF_REQUIRED'});
  const terminal={state:'FAILED',code:1,reason:'browser not found'};
  const reviewed=ledger.reconcileLegacy(old,terminal,{signature:'test'});
  assert.throws(()=>ledger.reconcileLegacy(old,terminal,{signature:'test'}),{message:'ALREADY_REVIEWED'});
  const next=ledger.plan(now,[old]);assert.equal(next.previous,reviewed.id);assert.match(next.previousResultDigest,/^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(file,'utf8'),prior);
});
