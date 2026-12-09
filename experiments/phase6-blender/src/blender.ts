import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runProcess } from '../../../src/process/runner.js';
import { BlenderExperimentError } from './errors.js';
import type { ExperimentConfig } from './config.js';
import { framePath } from './frames.js';

export interface RenderStats { wallMs:number; initMs:number; frameMs:number[]; blenderVersion:string; peakRssMb:number|null; cpuSeconds:number|null }
async function sampleProcesses(root:string, started:number):Promise<{rss:number|null;cpu:number|null}> {
  if(process.platform==='linux') {
    let rss=0,cpu=0,found=false;
    for(const entry of fs.readdirSync('/proc')) {
      if(!/^\\d+$/.test(entry)) continue;
      try {
        const base=`/proc/${entry}/`,cmd=fs.readFileSync(base+'cmdline','utf8');
        if(!cmd.includes(path.join(root,'experiments','phase6-blender','blender','scene.py'))) continue;
        const status=fs.readFileSync(base+'status','utf8'),stat=fs.readFileSync(base+'stat','utf8');
        const hwm=Number(status.match(/^VmHWM:\\s+(\\d+)/m)?.[1]??0),fields=stat.slice(stat.lastIndexOf(')')+2).trim().split(/\\s+/);
        const hz=100; rss=Math.max(rss,hwm/1024); cpu+=((Number(fields[11])+Number(fields[12]))/hz); found=true;
      } catch { /* process exited during sample */ }
    }
    return {rss:found?rss:null,cpu:found?cpu:null};
  }
  if(process.platform==='win32') {
    const script="$p=Get-CimInstance Win32_Process -Filter \"Name='blender.exe'\" | Where-Object { $_.CommandLine -like '*scene.py*' }; $p | Select-Object WorkingSetSize,KernelModeTime,UserModeTime | ConvertTo-Json -Compress";
    const r=await runProcess('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],{cwd:root,timeoutMs:5000});
    if(!r.ok||!r.stdout.trim()) return {rss:null,cpu:null};
    try {const items=JSON.parse(r.stdout) as Array<{WorkingSetSize:number;KernelModeTime:number;UserModeTime:number}>|{WorkingSetSize:number;KernelModeTime:number;UserModeTime:number};const list=Array.isArray(items)?items:[items];return {rss:Math.max(...list.map(x=>x.WorkingSetSize))/1048576,cpu:list.reduce((n,x)=>n+(x.KernelModeTime+x.UserModeTime)/1e7,0)};} catch{return {rss:null,cpu:null};}
  }
  return {rss:null,cpu:null};
}
function findBlender(root:string):string|null {
  if (process.env.REEL_BLENDER) return fs.existsSync(process.env.REEL_BLENDER) ? process.env.REEL_BLENDER : null;
  const p = process.platform === 'win32' ? path.join(root,'.tools','win','blender-4.5.17-windows-x64','blender.exe') : path.join(root,'.tools','linux','blender-4.5.17-linux-x64','blender');
  return fs.existsSync(p) ? p : null;
}
export async function renderFrames(opts:{root:string;configFile:string;config:ExperimentConfig;outDir:string;frames:number[];timeoutMs:number;signal?:AbortSignal;onProgress?:(n:number,ms:number)=>void}):Promise<RenderStats> {
  const blender=findBlender(opts.root); if(!blender) throw new BlenderExperimentError('BLENDER_NOT_FOUND','Blender executable not found (set REEL_BLENDER)');
  fs.mkdirSync(opts.outDir,{recursive:true});
  for(const f of fs.readdirSync(opts.outDir)) if(f.endsWith('.partial.png')) fs.unlinkSync(path.join(opts.outDir,f));
  const sceneFile=path.join(opts.root,'experiments','phase6-blender','blender','scene.py');
  const runtimeConfig={...opts.config,frames:opts.frames,outDir:path.resolve(opts.outDir)};
  const cfgTmp=path.join(opts.outDir,'.blender-run-config.json'); fs.writeFileSync(cfgTmp,JSON.stringify(runtimeConfig));
  let initMs=0, blenderVersion='', frameMs:number[]=[],peakRssMb:number|null=null,cpuSeconds:number|null=null;
  const t=performance.now();
  const extraEnv:Record<string,string>={};
  const libs=path.join(opts.root,'.tools','linux','libs','usr','lib','x86_64-linux-gnu');
  if(process.platform==='linux'&&fs.existsSync(libs)) extraEnv.LD_LIBRARY_PATH=`${libs}${process.env.LD_LIBRARY_PATH?`:${process.env.LD_LIBRARY_PATH}`:''}`;
  let sampling=false;
  const sampler=setInterval(async()=>{if(sampling)return;sampling=true;try{const m=await sampleProcesses(opts.root,t);if(m.rss!==null)peakRssMb=Math.max(peakRssMb??0,m.rss);if(m.cpu!==null)cpuSeconds=m.cpu;}finally{sampling=false;}},1000);
  const r=await runProcess(blender,['-b','--factory-startup','-noaudio','--python-exit-code','3','--python',sceneFile,'--','--config',cfgTmp],{
    cwd:opts.root,timeoutMs:opts.timeoutMs,signal:opts.signal,extraEnv,
    onLine:(_stream,line)=>{
      if(line.startsWith('REEL_READY ')){try{const x=JSON.parse(line.slice(11));initMs=x.initMs;blenderVersion=x.blender;}catch{}}
      else if(line.startsWith('REEL_FRAME ')){const m=line.match(/^REEL_FRAME (\d+) (\d+)$/);if(m){const n=Number(m[1]),ms=Number(m[2]);frameMs.push(ms);opts.onProgress?.(n,ms);}}
    }
  });
  clearInterval(sampler);
  try { fs.unlinkSync(cfgTmp); } catch {}
  try {const m=await sampleProcesses(opts.root,t);if(m.rss!==null)peakRssMb=Math.max(peakRssMb??0,m.rss);if(m.cpu!==null)cpuSeconds=m.cpu;}catch{}
  if(r.aborted) throw new BlenderExperimentError('CANCELLED','render cancelled');
  if(r.timedOut) throw new BlenderExperimentError('RENDER_TIMEOUT',`Blender exceeded ${opts.timeoutMs} ms`);
  if(!r.ok) throw new BlenderExperimentError('RENDER_FAILED',`Blender exit ${r.exitCode ?? r.signal}: ${(r.stderr||r.stdout).trim().slice(-4000)}`);
  for(const n of opts.frames) if(!fs.existsSync(framePath(opts.outDir,n))) throw new BlenderExperimentError('RENDER_FAILED',`Blender did not produce frame ${n}`);
  return {wallMs:performance.now()-t,initMs,frameMs,blenderVersion,peakRssMb,cpuSeconds};
}
