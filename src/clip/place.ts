// Where narration lands on an existing clip, and the subtitle cues that follow from it. Pure functions.
// Unlike a project, a clip has a fixed length: the narration is fitted to the picture, not the other way round.
import { cutCues } from '../timeline/service.js';

export interface Word {
  w: string;
  t0: number;
  t1: number;
}

export interface SpokenLine {
  id: string;
  text: string;
  /** Seconds of audio. */
  duration: number;
  /** Audio file of the line. */
  file: string;
  /** Script words, times relative to the start of the line. */
  words: Word[];
}

export interface PlacedLine extends SpokenLine {
  t0: number;
  t1: number;
  /** Words with times on the clip's axis. */
  words: Word[];
}

export interface Cue {
  t0: number;
  t1: number;
  text: string;
}

export const PLACE_DEFAULTS = { lead: 0.6, tail: 0.8, minGap: 0.25, maxGap: 2.0 };

const round = (x: number): number => Math.round(x * 1000) / 1000;

/**
 * Spreads the lines over the clip: equal pauses between them, capped at maxGap so a short narration is not
 * stretched thin. When the audio does not fit, ok is false and `needed` is the clip length it would take.
 */
export function placeNarration(lines: SpokenLine[], clipDur: number, o: Partial<typeof PLACE_DEFAULTS> = {}): { ok: boolean; lines: PlacedLine[]; needed: number; gap: number } {
  const { lead, tail, minGap, maxGap } = { ...PLACE_DEFAULTS, ...o };
  const speech = lines.reduce((s, l) => s + l.duration, 0);
  const gaps = Math.max(0, lines.length - 1);
  const needed = round(lead + tail + speech + gaps * minGap);
  const free = clipDur - lead - tail - speech;
  const gap = gaps ? Math.min(maxGap, free / gaps) : 0;
  if (lines.length === 0 || needed > clipDur + 1e-6) return { ok: lines.length === 0, lines: [], needed, gap: 0 };
  let t = lead;
  const placed = lines.map(l => {
    const t0 = round(t);
    t += l.duration + gap;
    return { ...l, t0, t1: round(t0 + l.duration), words: l.words.map(w => ({ w: w.w, t0: round(t0 + w.t0), t1: round(t0 + w.t1) })) };
  });
  return { ok: true, lines: placed, needed, gap: round(gap) };
}

/** Holds each cue a little after its last word (reading time), never into the next cue or past the end. */
function hold(raw: Cue[], dur: number): Cue[] {
  return raw.map((c, i) => {
    const next = raw[i + 1]?.t0 ?? dur;
    const want = Math.max(c.t1 + 0.4, c.t0 + 1.2);
    return { t0: round(c.t0), t1: round(Math.max(c.t0 + 0.2, Math.min(want, next - 0.02))), text: c.text };
  });
}

export interface CueOptions {
  maxChars: number;
  maxRows: number;
}

export function cuesFromLines(lines: PlacedLine[], dur: number, o: CueOptions): Cue[] {
  return hold(lines.flatMap(l => cutCues(l.words, o.maxChars, o.maxRows)), dur);
}

/** Longest silence inside one cue of transcribed speech; a longer one means the speaker stopped. */
const PAUSE = 0.7;

/** Cues from recognised words: a sentence end or a long pause starts a new cue, then cues are cut to size. */
export function cuesFromTranscript(words: Word[], dur: number, o: CueOptions): Cue[] {
  const groups: Word[][] = [];
  let cur: Word[] = [];
  for (const w of words) {
    const prev = cur[cur.length - 1];
    if (prev && (w.t0 - prev.t1 > PAUSE || /[.!?…]$/.test(prev.w))) {
      groups.push(cur);
      cur = [];
    }
    cur.push(w);
  }
  if (cur.length) groups.push(cur);
  return hold(groups.flatMap(g => cutCues(g, o.maxChars, o.maxRows)), dur);
}
