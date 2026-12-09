import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { requireExperimentConfig } from '../src/config.js';
import { renderFrames } from '../src/blender.js';
import { BlenderExperimentError } from '../src/errors.js';
import { validateFrames } from '../src/frames.js';
const root=process.cwd(),cli=path.join(root,'dist/experiments/phase6-blender/src/cli.js');
const blenderFound=fs.existsSync(path.resolve('.tools',process.platform==='win32'?'win/blender-4.5.17-windows-x64/blender.exe':'linux/blender-4.5.17-linux-x64/blender'));
function run(args:string[],env:NodeJS.ProcessEnv={}){return spawnSync(process.execPath,[cli,...args],{cwd:root,encoding:'utf8',env:{...process.env,...env}});}
function config(dir:string,end=3,samples=1,extra:Record<string,unknown>={}) {
  const file=path.join(dir,'tiny.json');fs.writeFileSync(file,JSON.stringify({schema:'reel.exp.blender/v1',profile:{width:64,height:36,fps:24,frames:{start:1,end}},ext:{blender:{engine:'cycles',samples,denoise:false,seed:1,threads:0,...extra}}}));return file;
}
test('CLI returns usage/config errors as exit 2 and missing Blender as exit 1',()=>{
  assert.equal(run([]).status,2);const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-cli-'));
  try {const invalid=path.join(dir,'invalid.json');fs.writeFileSync(invalid,'{}');assert.equal(run(['render','--config',invalid]).status,2);const valid=path.resolve('experiments/phase6-blender/configs/reference.json');const miss=run(['render','--config',valid,'--out',path.join(dir,'out')],{REEL_BLENDER:path.join(dir,'absent')});assert.equal(miss.status,1);assert.match(miss.stderr,/BLENDER_NOT_FOUND/);}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('real Blender render validates and encodes a tiny CPU sequence', {timeout:180_000,skip:!blenderFound},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-real-'));
  try {const cfg=config(dir),out=path.join(dir,'out');const r=run(['all','--config',cfg,'--out',out,'--timeout','150']);assert.equal(r.status,0,r.stderr);assert.equal(fs.readdirSync(path.join(out,'frames')).filter(x=>x.endsWith('.png')).length,3);assert.ok(fs.existsSync(path.join(out,'tiny.mp4')));assert.ok(fs.existsSync(path.join(out,'metrics.json')));}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('Blender 4.5 Eevee Next renders headlessly', {timeout:120_000,skip:!blenderFound},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-eevee-'));
  try {const cfg=config(dir,1,1,{engine:'eevee'}),out=path.join(dir,'out');const r=run(['render','--config',cfg,'--out',out,'--frame','1']);assert.equal(r.status,0,r.stderr);assert.ok(fs.existsSync(path.join(out,'frames','frame_0001.png')));}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('single-frame render, resume and missing-frame encode refusal work', {timeout:180_000,skip:!blenderFound},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-resume-'));
  try {
    const cfg=config(dir),out=path.join(dir,'out'),frames=path.join(out,'frames');
    const single=run(['render','--config',cfg,'--out',out,'--frame','2']);assert.equal(single.status,0,single.stderr);assert.deepEqual(fs.readdirSync(frames).filter(x=>x.endsWith('.png')),['frame_0002.png']);
    const rejected=run(['encode','--config',cfg,'--out',out]);assert.equal(rejected.status,1);assert.match(rejected.stderr,/FRAMES_MISSING/);
    const full=run(['render','--config',cfg,'--out',out,'--resume']);assert.equal(full.status,0,full.stderr);const untouched=fs.statSync(path.join(frames,'frame_0002.png')).mtimeMs;
    fs.writeFileSync(path.join(frames,'frame_0001.png'),Buffer.from('truncated'));fs.unlinkSync(path.join(frames,'frame_0003.png'));
    const repaired=run(['render','--config',cfg,'--out',out,'--resume']);assert.equal(repaired.status,0,repaired.stderr);assert.equal(fs.statSync(path.join(frames,'frame_0002.png')).mtimeMs,untouched);
    assert.equal(fs.readdirSync(frames).filter(x=>x.endsWith('.partial.png')).length,0);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('Blender Python failure is mapped to RENDER_FAILED with exit 1', {timeout:120_000,skip:!blenderFound},()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-python-error-'));
  try {const cfg=config(dir,1,1,{testFailure:true}),r=run(['render','--config',cfg,'--out',path.join(dir,'out')]);assert.equal(r.status,1);assert.match(r.stderr,/RENDER_FAILED/);assert.match(r.stderr,/exit 3/);assert.match(r.stderr,/test-only scene failure/);}
  finally {fs.rmSync(dir,{recursive:true,force:true});}
});
test('cancellation is reported and the next start removes partial PNGs', {timeout:120_000,skip:!blenderFound},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'phase6-cancel-'));
  try {
    const cfg=config(dir,3,2048),out=path.join(dir,'out'),frames=path.join(out,'frames');
    if(process.platform==='win32') {
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),1800);
      try { await assert.rejects(renderFrames({root,configFile:cfg,config:requireExperimentConfig(cfg),outDir:frames,frames:[1,2,3],timeoutMs:90000,signal:controller.signal}),(e:unknown)=>e instanceof BlenderExperimentError&&e.code==='CANCELLED'); }
      finally {clearTimeout(timer);}
    } else {
      const child=spawn(process.execPath,[cli,'render','--config',cfg,'--out',out,'--timeout','90'],{cwd:root,stdio:'ignore'});
      await new Promise(resolve=>setTimeout(resolve,1800));child.kill('SIGINT');const exit=await new Promise<number|null>(resolve=>child.once('close',code=>resolve(code)));assert.equal(exit,130);
    }
    assert.equal(fs.readdirSync(frames).filter(x=>x.endsWith('.partial.png')).length,0);
    assert.deepEqual(validateFrames([1,2,3],frames,64,36).corrupt,[]);
    fs.writeFileSync(path.join(frames,'stale.partial.png'),Buffer.from('incomplete'));
    const restart=run(['render','--config',cfg,'--out',out,'--frame','1','--timeout','90']);assert.equal(restart.status,0,restart.stderr);assert.equal(fs.readdirSync(frames).filter(x=>x.endsWith('.partial.png')).length,0);assert.ok(fs.existsSync(path.join(frames,'frame_0001.png')));
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
