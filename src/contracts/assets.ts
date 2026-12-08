// Asset checks: the file is inside its base folder, exists, matches its sha256, and its licence/provenance are acceptable.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IssueList, ptr } from './issues.js';
import type { Asset } from './types.js';

/** Licences accepted without conditions. */
export const PERMISSIVE_LICENSES = new Set([
  'CC0-1.0', 'CC-BY-3.0', 'CC-BY-4.0', 'OFL-1.1', 'MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'Unlicense',
  'LicenseRef-Own', 'LicenseRef-Generated', 'LicenseRef-PublicDomain',
]);

/** Licences whose extra terms (share-alike, non-commercial, no-derivatives, copyleft, proprietary) must be accepted explicitly. */
const TERMS_PATTERNS = [/^CC-BY(-[A-Z]+)*-(SA|NC|ND)/, /^CC-BY-(NC|SA|ND)/, /^ODbL-/, /^GPL-/, /^AGPL-/, /^LGPL-/, /^LicenseRef-Proprietary$/];

/** Licences that require an attribution line in CREDITS. */
const ATTRIBUTION_PATTERNS = [/^CC-BY/, /^ODbL-/];

export function licenseNeedsTerms(id: string): boolean {
  return TERMS_PATTERNS.some(r => r.test(id));
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex')));
  });
}

/** True when `target` resolves inside `base` (after following symlinks when the file exists). */
export function isInside(base: string, target: string): boolean {
  const real = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const b = real(base);
  const t = real(target);
  const rel = path.relative(b, t);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Validates a list of assets declared in `file` (project.json or a template.json) at JSON pointer `prefix`,
 * with paths relative to `baseDir`. Returns the ids that are usable (declared, present, hash OK).
 */
export async function checkAssets(assets: Asset[], baseDir: string, file: string, prefix: string, issues: IssueList): Promise<Set<string>> {
  const usable = new Set<string>();
  const ids = new Set<string>();
  for (const a of assets) {
    if (ids.has(a.id)) issues.error('ASSET_DUPLICATE', file, prefix, `asset id "${a.id}" is declared more than once`);
    ids.add(a.id);
  }
  for (const [i, a] of assets.entries()) {
    const p = prefix + ptr(i);
    const lic = a.license.id;
    if (!PERMISSIVE_LICENSES.has(lic) && !licenseNeedsTerms(lic)) {
      issues.warn('LICENSE_UNKNOWN', file, p + '/license/id', `licence "${lic}" is not in the known list; check it before publishing`);
    }
    if (licenseNeedsTerms(lic) && a.license.acceptedTerms !== true) {
      issues.error('LICENSE_TERMS_NOT_ACCEPTED', file, p + '/license', `licence "${lic}" has extra terms (share-alike, non-commercial, copyleft or proprietary); set "acceptedTerms": true once they are reviewed`);
    }
    if (ATTRIBUTION_PATTERNS.some(r => r.test(lic)) && !a.license.attribution) {
      issues.error('LICENSE_ATTRIBUTION_MISSING', file, p + '/license', `licence "${lic}" requires an attribution line`);
    }
    for (const [k, from] of (a.source.from ?? []).entries()) {
      if (!ids.has(from)) issues.error('ASSET_PROVENANCE_UNKNOWN', file, p + ptr('source', 'from', k), `derived from unknown asset "${from}"`);
      if (from === a.id) issues.error('ASSET_PROVENANCE_SELF', file, p + ptr('source', 'from', k), 'an asset cannot be derived from itself');
    }
    const abs = path.resolve(baseDir, a.path);
    if (!isInside(baseDir, abs)) {
      issues.error('ASSET_OUTSIDE', file, p + '/path', `"${a.path}" resolves outside ${baseDir}`);
      continue;
    }
    let st: fs.Stats;
    try {
      st = fs.statSync(abs);
    } catch {
      issues.error('ASSET_MISSING', file, p + '/path', `file not found: ${a.path}`);
      continue;
    }
    if (!st.isFile()) {
      issues.error('ASSET_NOT_FILE', file, p + '/path', `${a.path} is not a regular file`);
      continue;
    }
    const actual = await sha256File(abs);
    if (actual !== a.sha256) {
      issues.error('ASSET_HASH_MISMATCH', file, p + '/sha256', `sha256 of ${a.path} is ${actual}, declared ${a.sha256}`);
      continue;
    }
    usable.add(a.id);
  }
  return usable;
}
