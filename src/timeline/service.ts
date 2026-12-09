// Timeline Service: places narration on the time axis from real audio durations, gives every script word a time,
// cuts subtitle cues from those word times, and records the inputs it was built from (to detect stale timelines).
import { createHash } from 'node:crypto';
import type { Project, Timeline } from '../contracts/types.js';
import type { AlignedWord } from '../voice/align.js';

export interface VoicedLine {
  id: string;
  duration: number;
  file: string;
  sha256: string;
  /** Script words with times relative to the clip start. */
  words: AlignedWord[];
}

export interface ServiceOptions {
  /** Hash of the voice settings the audio was made with. */
  voiceHash: string;
}

const DEFAULTS = { sectionLead: 1.0, lineGap: 0.5, sectionTail: 0.8, endHold: 1.5 };
const round = (x: number): number => Math.round(x * 1000) / 1000;

function sha(x: unknown): string {
  return createHash('sha256').update(JSON.stringify(x)).digest('hex');
}

/** Everything in project.json that changes where narration lands in time. */
export function narrationHash(p: Project): string {
  return sha({
    language: p.language,
    sections: p.sections.map(s => [s.id, s.duration ?? null]),
    narration: p.narration.map(l => [l.id, l.section, l.text, l.say ?? null, l.file ?? null]),
    timing: p.timing ?? null,
    // the tempo moves narration only when sections snap to the bar grid; otherwise music changes must not touch it
    bpm: p.timing?.snapToBar ? (p.music?.bpm ?? null) : null,
    subtitles: p.subtitles ?? null,
  });
}

/** Voice settings after defaults are applied (provider, voice, speed, lang). */
export function voiceSettingsHash(settings: Record<string, unknown>): string {
  return sha(settings);
}

const MAX_CHARS_DEFAULT = 42;

/**
 * Cuts one line's timed words into subtitle cues of at most maxRows × maxChars characters, preferring breaks after
 * punctuation. Cue text keeps the script's spelling and case.
 */
export function cutCues(words: Array<{ w: string; t0: number; t1: number }>, maxChars: number, maxRows: number): Array<{ t0: number; t1: number; text: string }> {
  const limit = maxChars * maxRows;
  const cues: Array<{ t0: number; t1: number; text: string }> = [];
  let cur: typeof words = [];
  const flush = (): void => {
    if (!cur.length) return;
    cues.push({ t0: cur[0]!.t0, t1: cur[cur.length - 1]!.t1, text: cur.map(x => x.w).join(' ') });
    cur = [];
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    const len = cur.reduce((n, x) => n + x.w.length + 1, 0) + w.w.length;
    if (cur.length && len > limit) flush();
    cur.push(w);
    const soFar = cur.reduce((n, x) => n + x.w.length + 1, 0);
    const rest = words.slice(i + 1).reduce((n, x) => n + x.w.length + 1, 0);
    // break after a clause when this cue is already well filled and the rest would not fit
    if (/[,;:.!?…]$/.test(w.w) && soFar > limit * 0.55 && soFar + rest > limit) flush();
  }
  flush();
  return cues;
}

export function buildVoiceTimeline(p: Project, voiced: Map<string, VoicedLine>, opts: ServiceOptions): Timeline {
  const lead = p.timing?.sectionLead ?? DEFAULTS.sectionLead;
  const gap = p.timing?.lineGap ?? DEFAULTS.lineGap;
  const tail = p.timing?.sectionTail ?? DEFAULTS.sectionTail;
  const endHold = p.timing?.endHold ?? DEFAULTS.endHold;
  const bar = p.timing?.snapToBar && p.music?.bpm ? (4 * 60) / p.music.bpm : 0;
  const sections: Timeline['sections'] = [];
  const lines: Timeline['lines'] = [];
  let t = 0;
  p.sections.forEach((s, si) => {
    // sections start on the bar grid when requested (the first one at 0)
    const t0 = si > 0 && bar ? Math.ceil(t / bar - 1e-9) * bar : t;
    const own = p.narration.filter(l => l.section === s.id);
    if (own.length === 0) t = t0 + (s.duration ?? 2);
    else {
      let cur = t0 + lead;
      for (const l of own) {
        const v = voiced.get(l.id);
        if (!v) throw new Error(`no audio for narration line "${l.id}"`);
        lines.push({
          id: l.id,
          section: s.id,
          t0: round(cur),
          t1: round(cur + v.duration),
          text: l.text,
          words: v.words.map(w => ({ w: w.w, t0: round(cur + w.t0), t1: round(cur + w.t1), source: w.source })),
          audio: { file: v.file, sha256: v.sha256, duration: v.duration },
          alignment: v.words.length && v.words.every(w => w.source === 'asr') ? 'asr' : v.words.some(w => w.source === 'asr') ? 'partial' : 'approximate',
        });
        cur += v.duration + gap;
      }
      t = cur - gap + tail;
    }
    if (si > 0) sections[si - 1]!.t1 = round(t0);
    sections.push({ id: s.id, t0: round(t0), t1: round(t) });
  });
  const dur = round(t + endHold);
  if (sections.length) sections[sections.length - 1]!.t1 = dur;

  const maxChars = p.subtitles?.maxCharsPerRow ?? MAX_CHARS_DEFAULT;
  const maxRows = p.subtitles?.maxRows ?? 2;
  const raw = lines.flatMap(l => cutCues(l.words ?? [], maxChars, maxRows).map(c => ({ ...c, line: l.id })));
  // hold each cue a little after its last word (reading time), never into the next cue
  const subtitles = raw.map((c, i) => {
    const next = raw[i + 1]?.t0 ?? dur;
    const want = Math.max(c.t1 + 0.4, c.t0 + 1.2);
    return { t0: round(c.t0), t1: round(Math.max(c.t0 + 0.2, Math.min(want, next - 0.02))), text: c.text, line: c.line };
  });
  return {
    contract: 'reel.timeline/v1',
    project: p.id,
    source: 'voice',
    dur,
    sections,
    lines,
    subtitles,
    inputs: { narration: narrationHash(p), voice: opts.voiceHash },
  };
}
