// MP4 muxer (FFmpeg). Combines the intermediate video, the phase-4 AAC (stream copy: never re-normalised, limited or
// re-encoded), optional selectable subtitles (mov_text) and project metadata. The delivery profile is technical, not
// creative: codec, CRF, pixel format, colour tags; fps and resolution come from the project.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import { probeMedia } from '../render/probe.js';
import { EngineError } from '../shared/errors.js';

export interface OutputProfile {
  /** encode = one H.264 encode to the profile below; copy = keep the intermediate video stream as is. */
  video: 'encode' | 'copy';
  codec: 'libx264';
  preset: string;
  crf: number;
  h264Profile: string;
  pixFmt: 'yuv420p';
  /** Colour tags written for general playback (BT.709, limited range). */
  colorspace: 'bt709';
  faststart: boolean;
  subtitles: 'mov_text';
}

export function defaultProfile(over: Partial<OutputProfile> = {}): OutputProfile {
  return { video: 'encode', codec: 'libx264', preset: 'medium', crf: 18, h264Profile: 'high', pixFmt: 'yuv420p', colorspace: 'bt709', faststart: true, subtitles: 'mov_text', ...over };
}

export interface MuxInput {
  video: string;
  audio: string;
  subtitles?: { file: string; language: string };
  out: string;
  fps: number;
  size: { width: number; height: number };
  profile: OutputProfile;
  metadata: Record<string, string>;
}

export interface MuxResult {
  file: string;
  args: string[];
  audioCopied: boolean;
  videoMode: 'encode' | 'copy';
  ms: number;
}

/** BCP 47 → ISO 639-2/B for MP4 language tags. */
export function iso6392(bcp47: string): string {
  const map: Record<string, string> = { es: 'spa', en: 'eng', pt: 'por', fr: 'fre', de: 'ger', it: 'ita', zh: 'chi', ja: 'jpn', ko: 'kor', ca: 'cat', eu: 'baq', gl: 'glg' };
  return map[bcp47.toLowerCase().split('-')[0]!] ?? 'und';
}

/** sha256 of one stream's compressed packets (FFmpeg streamhash muxer): equal hashes = the stream was copied. */
export async function streamHash(cfg: EngineConfig, file: string, kind: 'a' | 'v'): Promise<string> {
  const r = await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-i', file, '-map', `0:${kind}:0`, '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-'], { timeoutMs: 300_000 });
  if (!r.ok) throw new EngineError('PROCESS_FAILED', `streamhash of ${file} failed: ${r.stderr.trim()}`);
  // FFmpeg ≤ 7: "0,a,SHA256=<hex>"; FFmpeg ≥ 8 (format v2): "0,   <size>, <hex>" after "#" header lines
  const m = /SHA256=([0-9a-f]{64})/.exec(r.stdout) ?? /^\s*0,\s*\d+,\s*([0-9a-f]{64})\s*$/m.exec(r.stdout);
  if (!m) throw new EngineError('PROCESS_FAILED', `no stream hash for ${file}`);
  return m[1]!;
}

export async function muxMp4(cfg: EngineConfig, i: MuxInput): Promise<MuxResult> {
  const t0 = Date.now();
  for (const f of [i.video, i.audio, ...(i.subtitles ? [i.subtitles.file] : [])]) if (!fs.existsSync(f)) throw new EngineError('USAGE', `mux input not found: ${f}`);
  const a = await probeMedia(cfg, i.audio);
  if (!a.audio || a.audio.codec !== 'aac') throw new EngineError('USAGE', `mux audio must be the mastered AAC (got ${a.audio?.codec ?? 'no audio'}); the muxer does not re-encode audio`);
  const p = i.profile;
  const args = ['-hide_banner', '-nostats', '-v', 'error', '-y', '-i', i.video, '-i', i.audio];
  if (i.subtitles) args.push('-i', i.subtitles.file);
  args.push('-map', '0:v:0', '-map', '1:a:0');
  if (i.subtitles) args.push('-map', '2:s:0');
  if (p.video === 'encode') {
    // full-range JPEG-derived intermediate → limited-range BT.709 4:2:0 at the project size
    args.push('-vf', `scale=${i.size.width}:${i.size.height}:flags=lanczos:in_range=auto:out_range=tv:out_color_matrix=bt709,format=${p.pixFmt},setparams=range=tv:colorspace=${p.colorspace}:color_primaries=${p.colorspace}:color_trc=${p.colorspace}`,
      '-c:v', p.codec, '-preset', p.preset, '-crf', String(p.crf), '-profile:v', p.h264Profile, '-pix_fmt', p.pixFmt,
      '-color_range', 'tv', '-colorspace', p.colorspace, '-color_primaries', p.colorspace, '-color_trc', p.colorspace, '-r', String(i.fps));
  } else {
    args.push('-c:v', 'copy');
  }
  args.push('-c:a', 'copy');
  if (i.subtitles) args.push('-c:s', p.subtitles, '-metadata:s:s:0', `language=${iso6392(i.subtitles.language)}`);
  const lang = i.metadata.language ? iso6392(i.metadata.language) : null;
  if (lang) args.push('-metadata:s:a:0', `language=${lang}`, '-metadata:s:v:0', `language=${lang}`);
  args.push('-map_metadata', '-1');
  for (const [k, v] of Object.entries(i.metadata)) if (k !== 'language') args.push('-metadata', `${k}=${v}`);
  if (p.faststart) args.push('-movflags', '+faststart');
  args.push('-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact');
  fs.mkdirSync(path.dirname(path.resolve(i.out)), { recursive: true });
  const tmp = `${i.out}.part.mp4`;
  const r = await runProcess(cfg.tools.ffmpeg, [...args, tmp], { timeoutMs: 3 * 60 * 60_000 });
  if (!r.ok) {
    fs.rmSync(tmp, { force: true });
    throw new EngineError('PROCESS_FAILED', `ffmpeg mux failed: ${r.spawnError?.message ?? r.stderr.trim().split(/\r?\n/).slice(-5).join('\n')}`);
  }
  fs.renameSync(tmp, i.out);
  return { file: path.resolve(i.out), args, audioCopied: true, videoMode: p.video, ms: Date.now() - t0 };
}
