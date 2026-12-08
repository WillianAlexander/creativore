// Time anchors on narration: "@section.start" | "@section.end" | "<lineId>" | "<lineId>>" with an optional "+1.5"/"-0.5".
// Phase 1 checks them symbolically (before any voice exists): references, section membership and order.

export interface Anchor {
  kind: 'section-start' | 'section-end' | 'line-start' | 'line-end';
  line: string | null;
  offset: number;
}

const ANCHOR_RE = /^(@section\.(start|end)|([a-z][a-z0-9_-]{0,63})(>)?)([+-]\d+(?:\.\d+)?)?$/;

export function parseAnchor(text: string): Anchor | null {
  const m = ANCHOR_RE.exec(text);
  if (!m) return null;
  const offset = m[5] ? Number(m[5]) : 0;
  if (m[2]) return { kind: m[2] === 'start' ? 'section-start' : 'section-end', line: null, offset };
  return { kind: m[4] ? 'line-end' : 'line-start', line: m[3]!, offset };
}

/**
 * Position of an anchor inside its section for ordering: [rank, offset].
 * rank: section start = -1; line k start = 2k; line k end = 2k + 1; section end = +Infinity.
 * Offsets only break ties between anchors on the same point: real durations are unknown until the voice exists.
 */
export function anchorRank(a: Anchor, lineIndex: Map<string, number>): [number, number] {
  switch (a.kind) {
    case 'section-start': return [-1, a.offset];
    case 'section-end': return [Number.POSITIVE_INFINITY, a.offset];
    case 'line-start': return [2 * (lineIndex.get(a.line!) ?? 0), a.offset];
    case 'line-end': return [2 * (lineIndex.get(a.line!) ?? 0) + 1, a.offset];
  }
}

/** -1 a before b, 0 same point and offset, 1 a after b. */
export function compareAnchors(a: Anchor, b: Anchor, lineIndex: Map<string, number>): number {
  const [ra, oa] = anchorRank(a, lineIndex);
  const [rb, ob] = anchorRank(b, lineIndex);
  if (ra !== rb) return ra < rb ? -1 : 1;
  return oa === ob ? 0 : oa < ob ? -1 : 1;
}

/** Canonical text, so "s01+0" and "s01" compare equal when checking that scenes tile without gaps. */
export function canonicalAnchor(a: Anchor): string {
  const base = a.kind === 'section-start' ? '@section.start' : a.kind === 'section-end' ? '@section.end' : `${a.line}${a.kind === 'line-end' ? '>' : ''}`;
  return a.offset === 0 ? base : `${base}${a.offset > 0 ? '+' : ''}${a.offset}`;
}
