// Mastering with FFmpeg: two-pass loudnorm (linear) to the target loudness, a 4×-oversampled limiter at the true-peak
// ceiling, 48 kHz PCM 24-bit master WAV, then AAC; if the encoded AAC overshoots the ceiling (inter-sample peaks the
// codec adds), the master is redone with a lower limiter ceiling (up to 3 times). Every pass is measured.
import fs from 'node:fs';
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';

export interface Loudness {
  integrated: number;
  truePeak: number;
  lra: number;
}

export interface MasterResult {
  pass1: { input_i: number; input_tp: number; input_lra: number; input_thresh: number; target_offset: number };
  attempts: Array<{ ceilingDb: number; master: Loudness; aac: Loudness }>;
  final: { master: Loudness; aac: Loudness; ceilingDb: number };
}

const BITEXACT = ['-fflags', '+bitexact', '-flags:a', '+bitexact'];

async function ff(cfg: EngineConfig, args: string[]): Promise<string> {
  const r = await runProcess(cfg.tools.ffmpeg, ['-hide_banner', '-nostats', '-threads', '1', ...args], { timeoutMs: 30 * 60_000, maxOutputBytes: 16 * 1024 * 1024 });
  if (!r.ok) throw new EngineError('PROCESS_FAILED', `ffmpeg ${args.join(' ')} failed: ${r.spawnError?.message ?? r.stderr.trim().split(/\r?\n/).slice(-5).join('\n')}`);
  return r.stderr;
}

/** EBU R128 integrated loudness, true peak (dBTP) and loudness range of a file. */
export async function measureLoudness(cfg: EngineConfig, file: string): Promise<Loudness> {
  const err = await ff(cfg, ['-i', file, '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-']);
  const summary = err.slice(err.lastIndexOf('Summary:'));
  const num = (re: RegExp): number => {
    const m = re.exec(summary);
    return m ? Number(m[1]) : NaN;
  };
  return { integrated: num(/I:\s+(-?[\d.]+|-inf) LUFS/), truePeak: num(/Peak:\s+(-?[\d.]+|-inf) dBFS/), lra: num(/LRA:\s+(-?[\d.]+) LU/) };
}

function parseLoudnormJson(stderr: string): MasterResult['pass1'] {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end < start) throw new EngineError('PROCESS_FAILED', 'loudnorm did not print its measurement');
  const j = JSON.parse(stderr.slice(start, end + 1)) as Record<string, string>;
  const n = (k: string): number => Number(j[k]);
  return { input_i: n('input_i'), input_tp: n('input_tp'), input_lra: n('input_lra'), input_thresh: n('input_thresh'), target_offset: n('target_offset') };
}

export async function ffmpegVersion(cfg: EngineConfig): Promise<string> {
  const r = await runProcess(cfg.tools.ffmpeg, ['-version'], { timeoutMs: 20_000 });
  return (r.stdout.split(/\r?\n/)[0] ?? '').replace(/^ffmpeg version\s+/, '').split(' ')[0] ?? 'unknown';
}

export async function master(cfg: EngineConfig, premix: string, outWav: string, outAac: string, target: { lufs: number; truePeak: number; aacBitrate: string }): Promise<MasterResult> {
  const lr = 11;
  const err1 = await ff(cfg, ['-i', premix, '-af', `loudnorm=I=${target.lufs}:TP=${target.truePeak}:LRA=${lr}:print_format=json`, '-f', 'null', '-']);
  const p1 = parseLoudnormJson(err1);
  if (!Number.isFinite(p1.input_i) || p1.input_i < -70) throw new EngineError('PROCESS_FAILED', `premix is silent (measured ${p1.input_i} LUFS)`);
  const attempts: MasterResult['attempts'] = [];
  let ceiling = target.truePeak - 0.3;
  for (let attempt = 0; attempt < 4; attempt++) {
    const lim = Math.pow(10, ceiling / 20).toFixed(5);
    const filter = [
      `loudnorm=I=${target.lufs}:TP=${target.truePeak}:LRA=${lr}:measured_I=${p1.input_i}:measured_TP=${p1.input_tp}:measured_LRA=${p1.input_lra}:measured_thresh=${p1.input_thresh}:offset=${p1.target_offset}:linear=true:print_format=summary`,
      'aresample=192000',
      `alimiter=limit=${lim}:attack=5:release=50:level=false`,
      'aresample=48000',
    ].join(',');
    const tmpWav = `${outWav}.part.wav`;
    await ff(cfg, ['-y', '-i', premix, '-af', filter, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', ...BITEXACT, tmpWav]);
    const tmpAac = `${outAac}.part.m4a`;
    await ff(cfg, ['-y', '-i', tmpWav, '-c:a', 'aac', '-b:a', target.aacBitrate, '-ar', '48000', ...BITEXACT, '-map_metadata', '-1', tmpAac]);
    const m = await measureLoudness(cfg, tmpWav);
    const a = await measureLoudness(cfg, tmpAac);
    attempts.push({ ceilingDb: Math.round(ceiling * 100) / 100, master: m, aac: a });
    fs.renameSync(tmpWav, outWav);
    fs.renameSync(tmpAac, outAac);
    if (a.truePeak <= target.truePeak + 0.05 || attempt === 3) break;
    ceiling -= 0.5; // AAC added inter-sample overs: lower the ceiling and redo
  }
  const last = attempts[attempts.length - 1]!;
  return { pass1: p1, attempts, final: { master: last.master, aac: last.aac, ceilingDb: last.ceilingDb } };
}
