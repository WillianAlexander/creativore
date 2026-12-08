// Audio QC: turns measurements (worker analysis + EBU R128) into pass/warn/fail checks. Pure function, unit-testable.
import type { Loudness } from './master.js';
import type { AudioTimeline } from './timeline.js';

export interface Analysis {
  sampleRate: number;
  channels: number;
  subtype: string;
  duration: number;
  peakDb: number | null;
  clippedRuns: number;
  nonFinite: number;
  dcOffset: number;
  silences: Array<[number, number]>;
}

export interface QcCheck {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  value?: unknown;
  limit?: unknown;
}

export interface QcInput {
  timeline: AudioTimeline;
  /** Clip length per registry source id, to know when each track sounds. */
  sourceDurations: Record<string, number>;
  master: Analysis;
  masterLoudness: Loudness;
  aacLoudness: Loudness;
  aacDuration: number;
  premix: Analysis;
  inputs: Array<{ id: string; analysis: Analysis }>;
  ducking: { enabled: boolean; targetDb: number; measuredDb: number | null };
  events: { mapped: number; placed: number };
}

const round = (x: number, d = 2): number => Math.round(x * 10 ** d) / 10 ** d;

/** Intervals where some track is expected to sound. */
export function soundingIntervals(tl: AudioTimeline, durations: Record<string, number>): Array<[number, number]> {
  return tl.tracks.map(t => [t.at, t.until ?? t.at + (durations[t.source] ?? 0)] as [number, number]);
}

/** Silences overlapping a sounding interval by more than half their length (dropouts, missing audio). */
export function unexpectedSilences(silences: Array<[number, number]>, sounding: Array<[number, number]>, dur: number): Array<[number, number]> {
  return silences.filter(([a, b]) => {
    if (a < 0.5 || b > dur - 1.0) {
      // edges: fades and tails are allowed to be quiet; only flag silences that extend well inside
      const inner = [Math.max(a, 0.5), Math.min(b, dur - 1.0)];
      if (inner[1]! - inner[0]! < 1.0) return false;
      a = inner[0]!;
      b = inner[1]!;
    }
    const covered = sounding.reduce((s, [x, y]) => s + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);
    return covered > (b - a) * 0.5;
  });
}

export function runQc(q: QcInput): QcCheck[] {
  const c: QcCheck[] = [];
  const tl = q.timeline;
  const m = q.master;
  const fmtOk = m.sampleRate === 48000 && m.channels === 2 && m.subtype === 'PCM_24';
  c.push({ id: 'format', status: fmtOk ? 'ok' : 'fail', detail: `master ${m.sampleRate} Hz, ${m.channels} ch, ${m.subtype}`, limit: '48000 Hz, 2 ch, PCM_24' });
  const dd = Math.abs(m.duration - tl.dur);
  c.push({ id: 'duration', status: dd <= 0.05 ? 'ok' : 'fail', detail: `master ${round(m.duration, 3)} s vs timeline ${tl.dur} s`, value: round(dd, 3), limit: 0.05 });
  const ad = Math.abs(q.aacDuration - tl.dur);
  c.push({ id: 'aac-duration', status: ad <= 0.1 ? 'ok' : 'fail', detail: `AAC ${round(q.aacDuration, 3)} s vs timeline ${tl.dur} s`, value: round(ad, 3), limit: 0.1 });

  const target = tl.master.targetLufs;
  const li = q.masterLoudness.integrated;
  const ld = Math.abs(li - target);
  c.push({ id: 'loudness', status: ld <= 0.5 ? 'ok' : ld <= 1 ? 'warn' : 'fail', detail: `integrated ${li} LUFS (target ${target})`, value: li, limit: `${target} ±1` });
  const la = q.aacLoudness.integrated;
  c.push({ id: 'loudness-aac', status: Math.abs(la - target) <= 1 ? 'ok' : 'fail', detail: `AAC integrated ${la} LUFS`, value: la, limit: `${target} ±1` });
  const tp = tl.master.truePeak;
  c.push({ id: 'true-peak', status: q.masterLoudness.truePeak <= tp + 0.05 ? 'ok' : 'fail', detail: `master true peak ${q.masterLoudness.truePeak} dBTP (ceiling ${tp})`, value: q.masterLoudness.truePeak, limit: tp });
  c.push({ id: 'true-peak-aac', status: q.aacLoudness.truePeak <= tp + 0.05 ? 'ok' : 'fail', detail: `AAC true peak ${q.aacLoudness.truePeak} dBTP (ceiling ${tp})`, value: q.aacLoudness.truePeak, limit: tp });

  const clipFail = m.clippedRuns > 0 || q.premix.clippedRuns > 0;
  c.push({ id: 'clipping', status: clipFail ? 'fail' : 'ok', detail: `clipped runs: master ${m.clippedRuns}, premix ${q.premix.clippedRuns}`, value: m.clippedRuns + q.premix.clippedRuns, limit: 0 });
  const clippedInputs = q.inputs.filter(i => i.analysis.clippedRuns > 0);
  c.push({ id: 'input-clipping', status: clippedInputs.length ? 'warn' : 'ok', detail: clippedInputs.length ? `inputs already clipped: ${clippedInputs.map(i => `${i.id} (${i.analysis.clippedRuns})`).join(', ')}` : 'no input is clipped', value: clippedInputs.map(i => i.id) });
  const nf = m.nonFinite + q.premix.nonFinite + q.inputs.reduce((s, i) => s + i.analysis.nonFinite, 0);
  c.push({ id: 'non-finite', status: nf ? 'fail' : 'ok', detail: `${nf} NaN/Inf samples`, value: nf, limit: 0 });
  c.push({ id: 'dc-offset', status: m.dcOffset > 0.01 ? 'warn' : 'ok', detail: `DC offset ${m.dcOffset}`, value: m.dcOffset, limit: 0.01 });

  const unexpected = unexpectedSilences(m.silences, soundingIntervals(tl, q.sourceDurations), tl.dur);
  c.push({
    id: 'silence',
    status: unexpected.length ? 'fail' : 'ok',
    detail: unexpected.length ? `unexpected silence at ${unexpected.map(([a, b]) => `${a}–${b} s`).join(', ')}` : `no unexpected silence (${m.silences.length} quiet span(s) where nothing is scheduled)`,
    value: unexpected,
  });

  if (q.ducking.enabled) {
    const md = q.ducking.measuredDb;
    // attack/release ramps keep the average a little above the full depth: accept ≥ 75 % of the target
    const ok = md !== null && md <= q.ducking.targetDb * 0.75;
    c.push({ id: 'ducking', status: ok ? 'ok' : 'warn', detail: md === null ? 'ducking could not be measured' : `music ducked ${md} dB under narration (target ${q.ducking.targetDb} dB)`, value: md, limit: q.ducking.targetDb * 0.75 });
  }
  c.push({ id: 'sfx-sync', status: q.events.placed === q.events.mapped ? 'ok' : 'fail', detail: `${q.events.placed} of ${q.events.mapped} mapped scene events placed as effects`, value: q.events.placed, limit: q.events.mapped });
  return c;
}
