// Provisional timeline from text length (no audio). Lets the runtime and resolver run before voice exists;
// phase 3 replaces it with measured voice durations (source "voice"). Deterministic.
import type { Project, Timeline } from '../contracts/types.js';

export interface EstimateOptions {
  /** Speaking rate. Default 2.6 words/s (~155 wpm, typical narration). */
  wordsPerSecond?: number;
  /** Shortest line, seconds. */
  minLine?: number;
}

const DEFAULTS = { sectionLead: 1.0, lineGap: 0.5, sectionTail: 0.8, endHold: 1.5 };
const round = (x: number): number => Math.round(x * 1000) / 1000;

export function estimateLineSeconds(text: string, wps: number, minLine: number): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  // sentence pauses: commas and full stops add a little
  const pauses = (text.match(/[,;:]/g)?.length ?? 0) * 0.15 + (text.match(/[.!?…](\s|$)/g)?.length ?? 0) * 0.25;
  return Math.max(minLine, words / wps + pauses);
}

export function estimateTimeline(p: Project, opts: EstimateOptions = {}): Timeline {
  const wps = opts.wordsPerSecond ?? 2.6;
  const minLine = opts.minLine ?? 1.2;
  const lead = p.timing?.sectionLead ?? DEFAULTS.sectionLead;
  const gap = p.timing?.lineGap ?? DEFAULTS.lineGap;
  const tail = p.timing?.sectionTail ?? DEFAULTS.sectionTail;
  const endHold = p.timing?.endHold ?? DEFAULTS.endHold;
  const sections: Timeline['sections'] = [];
  const lines: Timeline['lines'] = [];
  let t = 0;
  for (const s of p.sections) {
    const t0 = t;
    const own = p.narration.filter(l => l.section === s.id);
    if (own.length === 0) {
      t = t0 + (s.duration ?? 2);
    } else {
      let cur = t0 + lead;
      for (const l of own) {
        const d = estimateLineSeconds(l.say ?? l.text, wps, minLine);
        lines.push({ id: l.id, section: s.id, t0: round(cur), t1: round(cur + d), text: l.text });
        cur += d + gap;
      }
      t = cur - gap + tail;
    }
    sections.push({ id: s.id, t0: round(t0), t1: round(t) });
  }
  const dur = round(t + endHold);
  if (sections.length) sections[sections.length - 1]!.t1 = dur;
  return {
    contract: 'reel.timeline/v1',
    project: p.id,
    source: 'estimate',
    dur,
    sections,
    lines,
    // one cue per line in phase 2; phase 3 splits long lines with word timings
    // held ≥ max(1.8 s, speech + 0.3 s) but never past the next cue
    subtitles: lines.map((l, i) => {
      const next = lines[i + 1]?.t0 ?? dur;
      return { t0: l.t0, t1: round(Math.min(next - 0.02, Math.max(l.t1 + 0.3, l.t0 + 1.8))), text: l.text, line: l.id };
    }),
  };
}
