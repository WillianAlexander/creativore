#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadExperimentConfig, requireExperimentConfig } from './config.js';
import { BlenderExperimentError } from './errors.js';
import { renderFrames } from './blender.js';
import { pendingFrames, validateFrames } from './frames.js';
import { encodeVideo } from './encode.js';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../../..');
function usage():never { throw new Error('usage: cli.js <render|validate-frames|encode|all> [--config f] [--out dir] [--frames n,n] [--frame n] [--resume] [--timeout s]'); }
function args(argv:string[]) {
  const cmd=argv.shift(); if(!['render','validate-frames','encode','all'].includes(cmd??'')) usage();
  let config=path.join(root,'experiments','phase6-blender','configs','reference.json'),out:string|undefined,frames:number[]|undefined,timeout=600, resume=false;
  while(argv.length){const a=argv.shift()!; if(a==='--config')config=path.resolve(argv.shift()??'');else if(a==='--out')out=path.resolve(argv.shift()??'');else if(a==='--frames'){frames=(argv.shift()??'').split(',').map(Number);}else if(a==='--frame')frames=[Number(argv.shift())];else if(a==='--resume')resume=true;else if(a==='--timeout')timeout=Number(argv.shift());else usage();}
  if(frames?.some(n=>!Number.isInteger(n)||n<1)||!(timeout>0))usage();
  return {cmd:cmd!,config,out,frames,timeout,resume};
}
async function main(){
  const o=args(process.argv.slice(2)); const loaded=loadExperimentConfig(o.config);
  if(!loaded.config) throw new BlenderExperimentError('CONFIG_INVALID',loaded.issues.join('; '));
  const cfg=loaded.config,name=path.basename(o.config,path.extname(o.config)),out=o.out??path.join(root,'build','phase6','blender',name),framesDir=path.join(out,'frames');
  fs.mkdirSync(framesDir,{recursive:true});
  const full=Array.from({length:cfg.profile.frames.end-cfg.profile.frames.start+1},(_,i)=>cfg.profile.frames.start+i);
  const selected=o.frames??full;
  if(selected.some(n=>!full.includes(n))) throw new BlenderExperimentError('CONFIG_INVALID','requested frames must be within profile.frames');
  if(o.cmd==='validate-frames') {const v=validateFrames(selected,framesDir,cfg.profile.width,cfg.profile.height);console.log(JSON.stringify(v));if(v.missing.length)throw new BlenderExperimentError('FRAMES_MISSING',v.missing.join(','));if(v.corrupt.length)throw new BlenderExperimentError('FRAMES_CORRUPT',JSON.stringify(v.corrupt));return;}
  if(o.cmd==='encode'){const r=await encodeVideo(root,cfg,framesDir,path.join(out,`${name}.mp4`));console.log(JSON.stringify(r));return;}
  const controller=new AbortController(); const cancel=()=>controller.abort(); process.once('SIGINT',cancel);
  try {
    const todo=o.resume?pendingFrames(selected,framesDir,cfg.profile.width,cfg.profile.height):selected;
    const render=await renderFrames({root,configFile:o.config,config:cfg,outDir:framesDir,frames:todo,timeoutMs:o.timeout*1000,signal:controller.signal,onProgress:(n,ms)=>console.log(`REEL_FRAME ${n} ${ms}`)});
    const validation=validateFrames(selected,framesDir,cfg.profile.width,cfg.profile.height);
    if(validation.missing.length)throw new BlenderExperimentError('FRAMES_MISSING',validation.missing.join(','));
    if(validation.corrupt.length)throw new BlenderExperimentError('FRAMES_CORRUPT',JSON.stringify(validation.corrupt));
    if(o.cmd==='all') {
      if(selected.length!==full.length||selected.some((n,i)=>n!==full[i])) throw new BlenderExperimentError('CONFIG_INVALID','all requires the complete configured frame range');
      const encoded=await encodeVideo(root,cfg,framesDir,path.join(out,`${name}.mp4`));
      const sorted=[...render.frameMs].sort((a,b)=>a-b),p95=sorted.length?sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*.95)-1)]:0;
      const metrics={schema:'reel.exp.blendermetrics/v1',platform:process.platform,blenderVersion:render.blenderVersion,engine:cfg.ext.blender.engine,settings:cfg,initMs:render.initMs,renderMs:render.wallMs,perFrame:{avg:sorted.length?sorted.reduce((a,b)=>a+b,0)/sorted.length:0,min:sorted[0]??0,max:sorted.at(-1)??0,p95},peakRssMb:render.peakRssMb,cpuSeconds:render.cpuSeconds,cpuUtilisationPercent:render.cpuSeconds===null?null:render.cpuSeconds/(render.wallMs/1000)*100,frames:selected.length,frameBytes:validation.ok.reduce((a,x)=>a+x.bytes,0),mp4Bytes:encoded.bytes,probe:encoded.probe,validation:{missing:validation.missing,corrupt:validation.corrupt,ok:validation.ok.length},tempCleanup:!fs.readdirSync(framesDir).some(f=>f.endsWith('.partial.png'))};
      fs.writeFileSync(path.join(out,'metrics.json'),JSON.stringify(metrics,null,2));
    }
  } finally {process.removeListener('SIGINT',cancel);}
}
main().catch(e=>{const code=e instanceof BlenderExperimentError?e.code:'USAGE';console.error(`${code}: ${(e as Error).message}`);process.exitCode=code==='CONFIG_INVALID'||code==='USAGE'?2:code==='CANCELLED'?130:1;});
