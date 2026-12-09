import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pendingFrames, validateFrames } from '../src/frames.js';
function png(w:number,h:number):Buffer {
  const chunk=(type:string,data:Buffer)=>{const len=Buffer.alloc(4);len.writeUInt32BE(data.length);return Buffer.concat([len,Buffer.from(type),data,Buffer.alloc(4)]);};
  const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(w,0);ihdr.writeUInt32BE(h,4);ihdr[8]=8;ihdr[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IEND',Buffer.alloc(0))]);
}
test('frame validation identifies missing, truncated, wrong-size, and bad-signature frames',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-frames-'));
  try {
    const truncated=Buffer.from([137,80,78,71,13,10,26,10]);
    const ihdr=Buffer.alloc(13);ihdr.writeUInt32BE(2,0);ihdr.writeUInt32BE(2,4);ihdr[8]=8;ihdr[9]=2;
    const len=Buffer.alloc(4);len.writeUInt32BE(13);
    fs.writeFileSync(path.join(dir,'frame_0002.png'),Buffer.concat([truncated,len,Buffer.from('IHDR'),ihdr,Buffer.alloc(4)]));
    fs.writeFileSync(path.join(dir,'frame_0003.png'),png(4,2));
    fs.writeFileSync(path.join(dir,'frame_0004.png'),Buffer.from('not png'));
    const result=validateFrames([1,2,3,4],dir,2,2);
    assert.deepEqual(result.missing,[1]); assert.deepEqual(result.corrupt.map(x=>x.n),[2,3,4]);
    assert.match(result.corrupt[0]!.reason,/IEND/); assert.match(result.corrupt[1]!.reason,/dimensions/); assert.match(result.corrupt[2]!.reason,/signature/);
    assert.deepEqual(pendingFrames([1,2,3,4],dir,2,2),[1,2,3,4]);
    assert.equal(fs.existsSync(path.join(dir,'frame_0002.png')),false);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
