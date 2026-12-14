// Video side of a clip, all FFmpeg: probing the source, stills for the script writer and the final file
// (subtitles burnt in, mastered audio, a selectable subtitle track).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';
import type { Frame } from './script.js';

export interface MediaInfo {
  width: number;
  height: number;
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
}

export async function probe(cfg: EngineConfig, file: string): Promise<MediaInfo> {
  const r = await runProcess(cfg.tools.ffprobe, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 60_000 });
  if (!r.ok) throw new EngineError('PROCESS_FAILED', `ffprobe could not read ${file}: ${r.spawnError?.message ?? r.stderr.trim()}`);
  const j = JSON.parse(r.stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type: string; width?: number; height?: number; duration?: string; side_data_list?: Array<{ rotation?: number }> }> };
  const v = j.streams?.find(s => s.codec_type === 'video');
  const turned = Math.abs(v?.side_data_list?.find(d => d.rotation !== undefined)?.rotation ?? 0) % 180 === 90;
  return {
    width: (turned ? v?.height : v?.width) ?? 0,
    height: (turned ? v?.width : v?.height) ?? 0,
    duration: Number(v?.duration ?? j.format?.duration ?? 0) || Number(j.format?.duration ?? 0),
    hasVideo: v !== undefined,
    hasAudio: j.streams?.some(s => s.codec_type === 'audio') ?? false,
  };
}

/** n stills spread over the clip, small JPEGs: enough for a model to see what happens and when. */
export async function sampleFrames(cfg: EngineConfig, video: string, duration: number, n: number): Promise<Frame[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-clip-frames-'));
  try {
    const frames: Frame[] = [];
    for (let i = 0; i < n; i++) {
      const t = Math.round(((i + 0.5) * duration) / n * 100) / 100;
      const out = path.join(dir, `${i}.jpg`);
      const r = await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', '-ss', String(t), '-i', video, '-frames:v', '1', '-vf', 'scale=768:-2', '-q:v', '4', out], { timeoutMs: 60_000 });
      if (!r.ok || !fs.existsSync(out)) throw new EngineError('PROCESS_FAILED', `ffmpeg could not take a still at ${t}s: ${r.spawnError?.message ?? r.stderr.trim()}`);
      frames.push({ t, jpeg: fs.readFileSync(out) });
    }
    return frames;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ISO_639_2: Record<string, string> = { es: 'spa', en: 'eng', pt: 'por', fr: 'fra', de: 'deu', it: 'ita', ca: 'cat', nl: 'nld', ja: 'jpn', zh: 'zho', ko: 'kor' };

export interface FinalInput {
  video: string;
  /** Mastered AAC. */
  audio: string;
  /** Paths as FFmpeg's filter parser will read them: relative to the working folder, no drive letters. */
  ass: string;
  srt: string;
  fontsDir: string | null;
  duration: number;
  language: string;
  out: string;
  burnIn: boolean;
}

/**
 * FFmpeg arguments for the delivered file. Burn-in re-encodes the picture (H.264, CRF 18); without it the picture
 * is copied untouched. The clip keeps its own length: the audio was mixed to it.
 */
export function finalArgs(f: FinalInput): string[] {
  const lang = ISO_639_2[f.language.toLowerCase().split('-')[0]!] ?? 'und';
  const video = f.burnIn
    ? ['-vf', `subtitles=${f.ass}${f.fontsDir ? `:fontsdir=${f.fontsDir}` : ''}`, '-c:v', 'libx264', '-crf', '18', '-preset', 'medium', '-pix_fmt', 'yuv420p']
    : ['-c:v', 'copy'];
  return [
    '-hide_banner', '-nostats', '-v', 'error', '-y',
    '-i', f.video, '-i', f.audio, '-i', f.srt,
    ...video,
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0',
    '-c:a', 'copy',
    '-c:s', 'mov_text', '-metadata:s:s:0', `language=${lang}`, '-metadata:s:a:0', `language=${lang}`,
    '-t', String(f.duration),
    '-movflags', '+faststart',
    f.out,
  ];
}

export async function renderFinal(cfg: EngineConfig, cwd: string, f: FinalInput): Promise<void> {
  fs.mkdirSync(path.dirname(f.out), { recursive: true });
  const tmp = `${f.out}.part.mp4`;
  const r = await runProcess(cfg.tools.ffmpeg, finalArgs({ ...f, out: tmp }), { cwd, timeoutMs: 2 * 60 * 60_000 });
  if (!r.ok) {
    fs.rmSync(tmp, { force: true });
    throw new EngineError('PROCESS_FAILED', `ffmpeg could not write the clip: ${r.spawnError?.message ?? r.stderr.trim().split(/\r?\n/).slice(-6).join('\n')}`);
  }
  fs.renameSync(tmp, f.out);
}
