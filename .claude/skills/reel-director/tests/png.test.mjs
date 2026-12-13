import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {auditPng,auditVisual} from '../tools/png.mjs';

function chunk(type,buf){
  const body=Buffer.concat([Buffer.from(type),buf]);let crc=0xffffffff;
  for(const byte of body){crc^=byte;for(let n=0;n<8;n++)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}
  const out=Buffer.alloc(body.length+8);out.writeUInt32BE(buf.length);body.copy(out,4);out.writeUInt32BE((crc^0xffffffff)>>>0,out.length-4);return out;
}
function png(r,g,b){
  const h=Buffer.alloc(13);h.writeUInt32BE(1);h.writeUInt32BE(1,4);h[8]=8;h[9]=2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',h),chunk('IDAT',deflateSync(Buffer.from([0,r,g,b]))),chunk('IEND',Buffer.alloc(0))]);
}
const red=png(255,0,0),blue=png(0,0,255),black=png(0,0,0);
const hash=b=>createHash('sha256').update(b).digest('hex');
const record=(n,b,file=`f${n}.png`)=>({n,file,sha256:hash(b)});
const inv=frames=>({firstFrame:1,lastFrame:frames.length,width:1,height:1,frames});
async function fixture(t){const d=await realpath(await mkdtemp(path.join(tmpdir(),'director-png-')));t.after(()=>rm(d,{recursive:true,force:true}));return d;}
const code=(r,c)=>r.findings.some(x=>x.code===c);

test('complete PNG sequence passes and files remain byte-identical',async t=>{
  const directory=await fixture(t);await writeFile(path.join(directory,'f1.png'),red);await writeFile(path.join(directory,'f2.png'),blue);
  const r=await auditPng({directory,inventory:inv([record(1,red),record(2,blue)])});assert.equal(r.status,'PASS');assert.equal(r.coverage.inspected,2);assert.deepEqual(await readFile(path.join(directory,'f1.png')),red);
});
test('missing file and incorrect hash are reported separately',async t=>{
  const directory=await fixture(t);const inventory=inv([record(1,red)]);const missing=await auditPng({directory,inventory});assert.equal(missing.status,'FAIL');assert.ok(code(missing,'MISSING_FRAME'));
  await writeFile(path.join(directory,'f1.png'),blue);const mismatch=await auditPng({directory,inventory});assert.equal(mismatch.status,'FAIL');assert.ok(code(mismatch,'HASH_MISMATCH'));
});
test('accidental repeat fails; both frames must be within a declared hold',async t=>{
  const directory=await fixture(t);for(const n of [1,2])await writeFile(path.join(directory,`f${n}.png`),red);const inventory=inv([record(1,red),record(2,red)]);
  const failed=await auditPng({directory,inventory});assert.equal(failed.status,'FAIL');assert.ok(code(failed,'FREEZE'));
  const passed=await auditPng({directory,inventory,allowedRepeats:[{fromFrame:1,toFrame:2,reason:'intentional hold'}]});assert.equal(passed.status,'PASS');assert.ok(code(passed,'ALLOWED_REPEAT'));
  assert.ok(code(await auditPng({directory,inventory,allowedRepeats:[{fromFrame:2,toFrame:3,reason:'outside pair'}]}),'FREEZE'));
});
test('black image fails; framing is not fabricated and declared crop fails',async t=>{
  const directory=await fixture(t);const p=path.join(directory,'f1.png');await writeFile(p,black);
  const r=await auditVisual({directory,inventory:inv([record(1,black)])});assert.equal(r.status,'FAIL');assert.ok(code(r,'BLACK_FRAME'));
  await writeFile(p,red);const inventory=inv([record(1,red)]);assert.equal((await auditVisual({directory,inventory})).status,'NOT_RUN');
  const crop=await auditVisual({directory,inventory,subjectBoxes:{1:[-.01,.1,.9,.9]}});assert.equal(crop.status,'FAIL');assert.ok(code(crop,'CROP'));
});
test('corrupt PNG, extra frame, repeated number and incompatible resolution are detected',async t=>{
  const directory=await fixture(t);await writeFile(path.join(directory,'f1.png'),red);await writeFile(path.join(directory,'extra.png'),blue);
  assert.ok(code(await auditPng({directory,inventory:inv([record(1,red)])}),'EXTRA_FILE'));
  assert.ok(code(await auditPng({directory,inventory:inv([record(1,red),record(1,blue,'f2.png')])}),'FRAME_NUMBERING'));
  assert.ok(code(await auditPng({directory,inventory:{...inv([record(1,red)]),width:2}}),'RESOLUTION_MISMATCH'));
  const bad=Buffer.from(red);bad[40]^=1;await writeFile(path.join(directory,'f1.png'),bad);
  assert.ok(code(await auditPng({directory,inventory:inv([record(1,bad)])}),'CORRUPT_PNG'));
});
test('unsafe inventory path is blocked before any file is inspected',async t=>{
  const directory=await fixture(t);const r=await auditPng({directory,inventory:inv([record(1,red,'../outside.png')])});assert.equal(r.status,'FAIL');assert.ok(code(r,'UNSAFE_FILENAME'));assert.equal(r.coverage.inspected,0);
});
