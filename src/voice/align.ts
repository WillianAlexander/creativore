// Aligns the script's words (what subtitles show) with the words speech recognition timed, so every script word
// gets a time even when the recogniser spelled it differently, merged or split it. Unmatched words are
// interpolated between their matched neighbours in proportion to their length.
import { normalizeForMatch, wordSimilarity } from './text.js';

export interface TimedWord {
  w: string;
  t0: number;
  t1: number;
}

export interface AlignedWord extends TimedWord {
  source: 'asr' | 'interpolated';
}

const MATCH = 0.7;
const round = (x: number): number => Math.round(x * 1000) / 1000;

/**
 * @param script  script words in display form (e.g. "1950,", "Turing")
 * @param heard   recognised words with times relative to the clip start
 * @param duration clip length in seconds (bounds for interpolation)
 */
export function alignWords(script: string[], heard: TimedWord[], duration: number, lang: string): AlignedWord[] {
  const n = script.length;
  if (n === 0) return [];
  const sNorm = script.map(w => normalizeForMatch(w, lang).replace(/ /g, ''));
  const hNorm = heard.map(h => normalizeForMatch(h.w, lang).replace(/ /g, ''));
  const m = heard.length;
  // Needleman–Wunsch maximising similarity (gap cost 0, match score = similarity when ≥ MATCH)
  const score: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sim = wordSimilarity(sNorm[i - 1]!, hNorm[j - 1]!);
      const diag = score[i - 1]![j - 1]! + (sim >= MATCH ? sim : -0.01);
      score[i]![j] = Math.max(diag, score[i - 1]![j]!, score[i]![j - 1]!);
    }
  }
  const match = new Array<number>(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const sim = wordSimilarity(sNorm[i - 1]!, hNorm[j - 1]!);
    if (sim >= MATCH && Math.abs(score[i]![j]! - (score[i - 1]![j - 1]! + sim)) < 1e-9) {
      match[i - 1] = j - 1;
      i--;
      j--;
    } else if (score[i - 1]![j]! >= score[i]![j - 1]!) i--;
    else j--;
  }

  const out: AlignedWord[] = script.map((w, k) => {
    const h = match[k]! >= 0 ? heard[match[k]!]! : null;
    return h ? { w, t0: clamp(h.t0, 0, duration), t1: clamp(h.t1, 0, duration), source: 'asr' as const } : { w, t0: NaN, t1: NaN, source: 'interpolated' as const };
  });
  // fill runs of unmatched words between known bounds
  let k = 0;
  while (k < n) {
    if (out[k]!.source === 'asr') {
      k++;
      continue;
    }
    let e = k;
    while (e < n && out[e]!.source === 'interpolated') e++;
    const from = k > 0 ? out[k - 1]!.t1 : 0;
    const to = e < n ? out[e]!.t0 : duration;
    const span = Math.max(0, to - from);
    const lens = out.slice(k, e).map(x => Math.max(1, x.w.length));
    const total = lens.reduce((a, b) => a + b, 0);
    let acc = 0;
    for (let q = k; q < e; q++) {
      const t0 = from + (span * acc) / total;
      acc += lens[q - k]!;
      out[q]!.t0 = t0;
      out[q]!.t1 = from + (span * acc) / total;
    }
    k = e;
  }
  // monotonic, rounded
  let last = 0;
  for (const w of out) {
    w.t0 = round(Math.max(w.t0, last));
    w.t1 = round(Math.max(w.t1, w.t0));
    last = w.t0;
  }
  return out;
}

function clamp(x: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, x));
}
