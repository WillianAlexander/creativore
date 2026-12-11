import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {decisionBytes,verifyDecision} from '../tools/production-decision.mjs';

const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const payload={project:'rain-garden',revision:'a'.repeat(64),operation:'run',output:{width:1920,height:1080,fps:30},browserPath:'/usr/bin/chromium'};
const envelope=()=>({payload:structuredClone(payload),signature:sign(null,decisionBytes(payload),privateKey).toString('base64')});

test('canonical decision bytes bind exact payload and domain',()=>{
  assert.deepEqual(decisionBytes(payload),decisionBytes({browserPath:payload.browserPath,output:payload.output,operation:payload.operation,revision:payload.revision,project:payload.project}));
  assert.notDeepEqual(decisionBytes(payload),Buffer.from(JSON.stringify(payload)));
});

test('valid signature returns normalized envelope',()=>{
  const e=envelope();
  assert.deepEqual(verifyDecision(payload,e,publicKey),{payload,signature:e.signature});
});

test('approval, revision, and browser path changes invalidate signature',()=>{
  for(const changed of [{...payload,decision:'approve'},{...payload,revision:'b'.repeat(64)},{...payload,browserPath:'/other/chromium'}])
    assert.throws(()=>verifyDecision(changed,envelope(),publicKey));
});

test('forged signatures and malformed envelope contract are rejected',()=>{
  const e=envelope(); e.signature=Buffer.alloc(64).toString('base64');
  assert.throws(()=>verifyDecision(payload,e,publicKey));
  assert.throws(()=>verifyDecision(payload,{...envelope(),extra:true},publicKey));
  assert.throws(()=>verifyDecision(payload,{payload,signature:'not base64!'},publicKey));
});
