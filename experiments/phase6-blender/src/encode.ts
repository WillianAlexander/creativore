import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from '../../../src/process/runner.js';
import { loadConfig } from '../../../src/config/config.js';
import { probeMedia } from '../../../src/render/probe.js';
import { BlenderExperimentError } from './errors.js';
import type { ExperimentConfig } from './config.js';
import { validateFrames } from './frames.js';
function ffmpeg(root:string,configured:string):string {
  if(path.isAbsolute(configured)&&fs.existsSync(configured)) return configured;
  const candidate=process.platform==='win32'?path.join(root,'.tools','win','ffmpeg','bin','ffmpeg.exe'):path.join(root,'..','tools','ffmpeg');
  return fs.existsSync(candidate)?candidate:configured;
}
export async function encodeVideo(root:string,cfg:ExperimentConfig,framesDir:string,outFile:string):Promise<{probe:unknown;bytes:number}> {
  const expected=Array.from({length:cfg.profile.frames.end-cfg.profile.frames.start+1},(_,i)=>cfg.profile.frames.start+i);
  const valid=validateFrames(expected,framesDir,cfg.profile.width,cfg.profile.height);
  if(valid.missing.length) throw new BlenderExperimentError('FRAMES_MISSING',`missing frames: ${valid.missing.join(', ')}`);
  if(valid.corrupt.length) throw new BlenderExperimentError('FRAMES_CORRUPT',`corrupt frames: ${valid.corrupt.map(x=>`${x.n} (${x.reason})`).join(', ')}`);
  const engine=loadConfig(path.join(root,'engine.config.json'));
  const partial=outFile.replace(/\.mp4$/i,'.partial.mp4');
  try{fs.unlinkSync(partial);}catch{}
  const args=['-y','-v','error','-framerate',String(cfg.profile.fps),'-start_number',String(cfg.profile.frames.start),'-i',path.join(framesDir,'frame_%04d.png'),'-frames:v',String(expected.length),'-c:v','libx264','-preset','medium','-crf','18','-pix_fmt','yuv420p','-vf','scale=out_color_matrix=bt709:out_range=tv,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv','-movflags','+faststart','-an',partial];
  const r=await runProcess(ffmpeg(root,engine.tools.ffmpeg),args,{cwd:root,timeoutMs:600000});
  if(!r.ok){try{fs.unlinkSync(partial);}catch{} throw new BlenderExperimentError('ENCODE_FAILED',`FFmpeg failed: ${r.spawnError?.message??r.stderr.trim()}`);}
  try {
    const facts=await probeMedia(engine,partial), v=facts.video;
    if(!v||v.codec!=='h264'||v.width!==cfg.profile.width||v.height!==cfg.profile.height||v.fps!==cfg.profile.fps||v.frames!==expected.length) throw new Error(`unexpected media facts ${JSON.stringify(v)}`);
    fs.renameSync(partial,outFile); return {probe:facts,bytes:fs.statSync(outFile).size};
  } catch(e) { try{fs.unlinkSync(partial);}catch{} throw new BlenderExperimentError('ENCODE_FAILED',`encoded video verification failed: ${(e as Error).message}`); }
}
