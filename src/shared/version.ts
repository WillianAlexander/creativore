// Minimal version parsing and range checks for tool versions (no semver dependency needed for ">=22", ">=3.11 <3.14").

export type Version = [number, number, number];

/** Extracts the first dotted version number (e.g. "v22.11.0", "Python 3.12.3", "ffmpeg version 7.0.2-static"). */
export function parseVersion(text: string): Version | null {
  const m = /(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(text);
  if (!m) return null;
  return [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
}

export function compareVersions(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) {
    const d = a[i]! - b[i]!;
    if (d !== 0) return d;
  }
  return 0;
}

/** Space-separated comparators, all must hold: ">=3.11 <3.14", ">=22", "=7.0". */
export function satisfies(v: Version, range: string): boolean {
  const parts = range.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return true;
  return parts.every(part => {
    const m = /^(>=|<=|>|<|=)?\s*(.+)$/.exec(part);
    if (!m) throw new Error(`bad version range "${range}"`);
    const target = parseVersion(m[2]!);
    if (!target) throw new Error(`bad version range "${range}"`);
    const c = compareVersions(v, target);
    switch (m[1] ?? '=') {
      case '>=': return c >= 0;
      case '<=': return c <= 0;
      case '>': return c > 0;
      case '<': return c < 0;
      default: return c === 0;
    }
  });
}

export function formatVersion(v: Version): string {
  return v.join('.');
}
