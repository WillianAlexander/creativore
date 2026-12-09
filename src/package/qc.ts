// Final audiovisual QC of the delivered MP4 (reel.finalqc/v1). Every check is ok/warn/fail with value and limit; any
// fail makes the report not ok, and the orchestrator then refuses to finalize the production.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { measureLoudness } from '../audio/master.js';
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import { probeMedia, type MediaFacts } from '../render/probe.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { iso6392, streamHash } from './mux.js';

export const FINAL_QC_VERSION = 1;

export interface FinalQcInput {
  project: string;
  mp4: string;
  /** Film length from the timeline, seconds. */
  dur: number;
  fps: number;
  size: { width: number; height: number };
  /** The phase-4 AAC the MP4's audio must be a copy of. */
  aac: string | null;
  loudness: { targetLufs: number; truePeak: number; tolerance: number };
  subtitles: { enabled: boolean; srt: string | null; language: string };
  /** Renderer stills at known times (scene changes) for the sync check. */
  samples: Array<{ scene: string; t: number; still: string }>;
  audioReportOk: boolean;
  videoMode: 'encode' | 'copy';
  /** Minimum PSNR (dB) between the MP4 frame and the renderer still. */
  minPsnr?: number;
}

export interface FinalCheck {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  value?: unknown;
  limit?: unknown;
}

export interface FinalQcReport {
  contract: 'reel.finalqc/v1';
  version: number;
  project: string;
  file: string;
  sha256: string | null;
  bytes: number;
  facts: MediaFacts | null;
  checks: FinalCheck[];
  summary: { ok: number; warn: number; fail: number };
  ok: boolean;
  engine: { version: string };
}

interface Cue {
  t0: number;
  t1: number;
  text: string;
}

export function parseSrt(text: string): Cue[] {
  const sec = (s: string): number => {
    const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : NaN;
  };
  return text.replace(/\r/g, '').trim().split(/\n\s*\n/).filter(Boolean).map(block => {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    const [a, b] = lines[i]!.split('-->');
    return { t0: sec(a!), t1: sec(b!), text: lines.slice(i + 1).join('\n').trim() };
  });
}

async function psnr(cfg: EngineConfig, a: string, b: string, w: number, h: number): Promise<number> {
  const r = await runProcess(cfg.tools.ffmpeg, ['-hide_banner', '-nostats', '-i', a, '-i', b, '-lavfi', `[0:v]scale=${w}:${h},format=yuv444p[a];[1:v]scale=${w}:${h},format=yuv444p[b];[a][b]psnr`, '-f', 'null', '-'], { timeoutMs: 120_000 });
  const m = /average:(inf|[\d.]+)/.exec(r.stderr);
  return m ? (m[1] === 'inf' ? 99 : Number(m[1])) : 0;
}

export async function finalQc(cfg: EngineConfig, i: FinalQcInput): Promise<FinalQcReport> {
  const checks: FinalCheck[] = [];
  const add = (c: FinalCheck): void => { checks.push(c); };
  const finish = (facts: MediaFacts | null, sha: string | null, bytes: number): FinalQcReport => {
    const summary = { ok: 0, warn: 0, fail: 0 };
    for (const c of checks) summary[c.status]++;
    return { contract: 'reel.finalqc/v1', version: FINAL_QC_VERSION, project: i.project, file: path.basename(i.mp4), sha256: sha, bytes, facts, checks, summary, ok: summary.fail === 0, engine: { version: ENGINE_VERSION } };
  };

  // ---- file ----
  if (!fs.existsSync(i.mp4)) {
    add({ id: 'exists', status: 'fail', detail: `${i.mp4} not found` });
    return finish(null, null, 0);
  }
  add({ id: 'exists', status: 'ok', detail: 'file present' });
  const bytes = fs.statSync(i.mp4).size;
  add({ id: 'size', status: bytes > 1024 ? 'ok' : 'fail', detail: `${bytes} bytes`, value: bytes, limit: '> 1024' });
  if (bytes <= 1024) return finish(null, null, bytes);
  const sha = createHash('sha256').update(fs.readFileSync(i.mp4)).digest('hex');
  let m: MediaFacts;
  try {
    m = await probeMedia(cfg, i.mp4);
    add({ id: 'readable', status: m.video && m.audio ? 'ok' : 'fail', detail: m.video && m.audio ? 'ffprobe reads video and audio' : `missing ${m.video ? 'audio' : 'video'} stream` });
    if (!m.video || !m.audio) return finish(m, sha, bytes);
  } catch (e) {
    add({ id: 'readable', status: 'fail', detail: (e as Error).message.split('\n')[0]! });
    return finish(null, sha, bytes);
  }
  const dec = await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-i', i.mp4, '-map', '0:v:0', '-map', '0:a:0', '-f', 'null', '-'], { timeoutMs: 60 * 60_000 });
  const decErr = dec.stderr.trim();
  add({ id: 'decode', status: dec.ok && !decErr ? 'ok' : 'fail', detail: dec.ok && !decErr ? 'full decode without errors' : `decoder reported: ${decErr.split(/\r?\n/).slice(0, 3).join(' | ') || `exit ${dec.exitCode}`}` });
  add({ id: 'container', status: /mp4/.test(m.format.name) ? 'ok' : 'fail', detail: m.format.name });

  // ---- video ----
  const v = m.video;
  add({ id: 'video-codec', status: v.codec === 'h264' ? 'ok' : 'fail', detail: `${v.codec} ${v.profile ?? ''}`.trim(), limit: 'h264' });
  const pixOk = v.pixFmt === 'yuv420p';
  add({ id: 'pixel-format', status: pixOk ? 'ok' : i.videoMode === 'copy' && v.pixFmt === 'yuvj420p' ? 'warn' : 'fail', detail: pixOk ? 'yuv420p' : `${v.pixFmt} (${i.videoMode === 'copy' ? 'copied intermediate: full range, some players show it washed out' : 'not yuv420p'})`, limit: 'yuv420p' });
  add({ id: 'resolution', status: v.width === i.size.width && v.height === i.size.height ? 'ok' : 'fail', detail: `${v.width}x${v.height}`, limit: `${i.size.width}x${i.size.height}` });
  add({ id: 'fps', status: Math.abs(v.fps - i.fps) < 0.01 ? 'ok' : 'fail', detail: `${v.fps} fps`, limit: i.fps });
  const expectedFrames = Math.round(i.dur * i.fps);
  add({ id: 'frames', status: Math.abs(v.frames - expectedFrames) <= 1 ? 'ok' : 'fail', detail: `${v.frames} frames (expected ${expectedFrames})`, value: v.frames, limit: `${expectedFrames} ±1` });

  // ---- audio ----
  const a = m.audio;
  add({ id: 'audio-codec', status: a.codec === 'aac' ? 'ok' : 'fail', detail: a.codec, limit: 'aac' });
  add({ id: 'sample-rate', status: a.sampleRate === 48000 ? 'ok' : 'fail', detail: `${a.sampleRate} Hz`, limit: 48000 });
  add({ id: 'channels', status: a.channels === 2 ? 'ok' : 'fail', detail: `${a.channels} ch`, limit: 2 });
  if (i.aac) {
    const [h1, h2] = await Promise.all([streamHash(cfg, i.mp4, 'a'), streamHash(cfg, i.aac, 'a')]);
    add({ id: 'aac-copied', status: h1 === h2 ? 'ok' : 'fail', detail: h1 === h2 ? 'audio packets identical to the mastered AAC (stream copy)' : 'audio packets differ from the mastered AAC (re-encoded or altered)', value: { mp4: h1, master: h2 } });
  }

  // ---- durations and sync ----
  const tol = Math.max(1 / i.fps, 0.05) + 1024 / 48000;
  const span = Math.max(Math.abs(v.duration - a.duration), Math.abs(v.duration - i.dur), Math.abs(a.duration - i.dur));
  add({ id: 'duration', status: span <= tol ? 'ok' : 'fail', detail: `video ${v.duration} s, audio ${a.duration} s, timeline ${i.dur} s`, value: Math.round(span * 1000) / 1000, limit: Math.round(tol * 1000) / 1000 });
  const starts = Math.max(Math.abs(v.startTime), Math.abs(a.startTime));
  add({ id: 'start-times', status: starts <= 0.002 ? 'ok' : 'fail', detail: `video starts at ${v.startTime} s, audio at ${a.startTime} s`, value: starts, limit: 0.002 });
  if (i.samples.length) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-qc-'));
    try {
      // compare the renderer still with the MP4 frame at the expected time and its neighbours (±3 frames):
      // a good match at the expected frame = in sync; a clearly better match elsewhere = shifted picture
      const values: Array<{ scene: string; t: number; psnr: number; bestOffset: number; bestPsnr: number }> = [];
      const W = 3;
      for (const s of i.samples) {
        const n = Math.round(s.t * i.fps);
        const scores: Array<[number, number]> = [];
        for (let k = -W; k <= W; k++) {
          if (n + k < 0) continue;
          const frame = path.join(tmp, `f_${s.scene}_${k + W}.png`);
          await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', '-i', i.mp4, '-vf', `select=eq(n\\,${n + k})`, '-frames:v', '1', frame], { timeoutMs: 300_000 });
          scores.push([k, fs.existsSync(frame) && fs.existsSync(s.still) ? Math.round((await psnr(cfg, frame, s.still, i.size.width, i.size.height)) * 100) / 100 : 0]);
        }
        const at0 = scores.find(([k]) => k === 0)?.[1] ?? 0;
        const [bestOffset, bestPsnr] = scores.reduce((b, x) => (x[1] > b[1] ? x : b), [0, at0] as [number, number]);
        values.push({ scene: s.scene, t: s.t, psnr: at0, bestOffset, bestPsnr });
      }
      const min = i.minPsnr ?? 30;
      const shifted = values.filter(x => Math.abs(x.bestOffset) > 1 && x.bestPsnr - x.psnr > 1);
      const low = values.filter(x => x.psnr < min && !shifted.includes(x));
      const bad = [...shifted, ...low];
      const describe = (b: (typeof values)[number]): string => shifted.includes(b) ? `${b.scene}@${b.t.toFixed(3)}s shifted ${b.bestOffset > 0 ? '+' : ''}${b.bestOffset} frames (${b.psnr} → ${b.bestPsnr} dB)` : `${b.scene}@${b.t.toFixed(3)}s (${b.psnr} dB)`;
      add({ id: 'sync', status: bad.length ? 'fail' : 'ok', detail: bad.length ? `picture does not match the renderer: ${bad.map(describe).join(', ')}` : `MP4 frames match the renderer at ${values.length} scene change(s) (best match within ±1 frame)`, value: values, limit: `PSNR ≥ ${min} dB, best match within ±1 frame` });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ---- subtitles ----
  if (i.subtitles.enabled) {
    const track = m.subtitles.find(s => s.codec === 'mov_text');
    const lang = iso6392(i.subtitles.language);
    add({ id: 'subtitle-track', status: track && track.language === lang ? 'ok' : 'fail', detail: track ? `mov_text (${track.language})` : 'no mov_text track', limit: `mov_text, ${lang}` });
    const srtOk = !!i.subtitles.srt && fs.existsSync(i.subtitles.srt);
    add({ id: 'subtitle-file', status: srtOk ? 'ok' : 'fail', detail: srtOk ? path.basename(i.subtitles.srt!) : `external SRT missing: ${i.subtitles.srt}` });
    if (track && srtOk) {
      const out = path.join(os.tmpdir(), `reel-qc-subs-${process.pid}-${Date.now()}.srt`);
      try {
        await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', '-i', i.mp4, '-map', '0:s:0', out], { timeoutMs: 120_000 });
        const got = fs.existsSync(out) ? parseSrt(fs.readFileSync(out, 'utf8')) : [];
        const want = parseSrt(fs.readFileSync(i.subtitles.srt!, 'utf8'));
        const problems: string[] = [];
        if (got.length !== want.length) problems.push(`${got.length} cues in the MP4, ${want.length} in the SRT`);
        want.forEach((w, k) => {
          const g = got[k];
          if (!g) return;
          if (g.text !== w.text) problems.push(`cue ${k + 1} text differs`);
          if (Math.abs(g.t0 - w.t0) > 0.02 || Math.abs(g.t1 - w.t1) > 0.02) problems.push(`cue ${k + 1} shifted (${g.t0}–${g.t1} vs ${w.t0}–${w.t1})`);
        });
        const lastEnd = want.length ? want[want.length - 1]!.t1 : 0;
        if (lastEnd > i.dur + tol) problems.push(`last cue ends at ${lastEnd} s, after the film (${i.dur} s)`);
        add({ id: 'subtitle-content', status: problems.length ? 'fail' : 'ok', detail: problems.length ? problems.slice(0, 4).join('; ') : `${want.length} cues identical to the SRT`, value: { cues: want.length } });
      } finally {
        fs.rmSync(out, { force: true });
      }
    }
  } else {
    add({ id: 'subtitle-track', status: m.subtitles.length ? 'warn' : 'ok', detail: m.subtitles.length ? 'subtitles disabled but a track is present' : 'subtitles disabled; no track' });
  }

  // ---- loudness (the MP4's audio must still be the mastered audio) ----
  const l = await measureLoudness(cfg, i.mp4);
  const t = i.loudness;
  add({ id: 'loudness', status: Math.abs(l.integrated - t.targetLufs) <= t.tolerance ? 'ok' : 'fail', detail: `${l.integrated} LUFS (target ${t.targetLufs})`, value: l.integrated, limit: `${t.targetLufs} ±${t.tolerance}` });
  add({ id: 'true-peak', status: l.truePeak <= t.truePeak + 0.05 ? 'ok' : 'fail', detail: `${l.truePeak} dBTP (ceiling ${t.truePeak})`, value: l.truePeak, limit: t.truePeak });
  add({ id: 'audio-report', status: i.audioReportOk ? 'ok' : 'fail', detail: i.audioReportOk ? 'phase-4 audio QC passed' : 'phase-4 audio QC failed' });
  return finish(m, sha, bytes);
}
