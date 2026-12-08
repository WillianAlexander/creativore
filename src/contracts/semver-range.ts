// Template version requirements in scene refs: "explainer.title@^1.2.0", "@~1.2", "@1". No range unions.
import { compareVersions, parseVersion, type Version } from '../shared/version.js';

export interface TemplateRef {
  id: string;
  /** Requirement text after "@", or null when the scene accepts any version. */
  range: string | null;
}

export function parseTemplateRef(ref: string): TemplateRef {
  const at = ref.indexOf('@');
  return at < 0 ? { id: ref, range: null } : { id: ref.slice(0, at), range: ref.slice(at + 1) };
}

/**
 * ^1.2.0 → >=1.2.0 <2.0.0 (for 0.x: >=0.2.0 <0.3.0) · ~1.2.0 → >=1.2.0 <1.3.0 · 1 / 1.2 / 1.2.3 → that prefix.
 * Prerelease suffixes are ignored by parseVersion; templates should not ship prereleases to projects.
 */
export function versionSatisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v) return false;
  const op = range[0] === '^' || range[0] === '~' ? range[0] : '';
  const body = op ? range.slice(1) : range;
  const parts = body.split('.').map(Number);
  if (parts.some(n => !Number.isInteger(n) || n < 0) || parts.length < 1 || parts.length > 3) return false;
  const base: Version = [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
  if (op === '') return parts.every((n, i) => v[i] === n);
  if (compareVersions(v, base) < 0) return false;
  if (op === '~') return v[0] === base[0] && (parts.length < 2 || v[1] === base[1]);
  // caret: the left-most non-zero component is fixed
  if (base[0] > 0 || parts.length === 1) return v[0] === base[0];
  if (base[1] > 0 || parts.length === 2) return v[0] === 0 && v[1] === base[1];
  return v[0] === 0 && v[1] === 0 && v[2] === base[2];
}
