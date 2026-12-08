// Theme loading: themes/<id>/theme.json (reel.theme/v1) with its font assets checked for licence and hash.
import fs from 'node:fs';
import path from 'node:path';
import { checkAssets } from '../contracts/assets.js';
import { IssueList, ptr, type Issue } from '../contracts/issues.js';
import { validateDocument } from '../contracts/registry.js';
import type { ThemeManifest } from '../contracts/types.js';

export interface LoadedTheme {
  manifest: ThemeManifest;
  dir: string;
  file: string;
  valid: boolean;
  issues: Issue[];
}

export async function loadTheme(themesDir: string, id: string): Promise<LoadedTheme | null> {
  const dir = path.join(themesDir, id);
  const file = path.join(dir, 'theme.json');
  if (!fs.existsSync(file)) return null;
  const issues = new IssueList();
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    issues.error('JSON_PARSE', file, '', `cannot parse theme.json: ${(e as Error).message}`);
    return { manifest: {} as ThemeManifest, dir, file, valid: false, issues: issues.items };
  }
  const v = validateDocument(doc, 'theme', file);
  issues.add(v.issues);
  const m = doc as ThemeManifest;
  if (v.ok) {
    if (m.id !== id) issues.error('THEME_FOLDER_MISMATCH', file, '/id', `theme id "${m.id}" must equal its folder name "${id}"`);
    const assets = new Map((m.assets ?? []).map(a => [a.id, a]));
    const families = new Set<string>();
    m.fonts.forEach((f, i) => {
      const a = assets.get(f.asset);
      if (!a) issues.error('THEME_FONT_ASSET', file, ptr('fonts', i, 'asset'), `font asset "${f.asset}" is not declared in assets`);
      else if (a.type !== 'font') issues.error('THEME_FONT_ASSET', file, ptr('fonts', i, 'asset'), `asset "${f.asset}" must be of type font`);
      families.add(f.family);
    });
    // Every family used must be shipped: system fonts differ between Windows and Linux and break determinism.
    for (const [key, style] of Object.entries(m.typography)) {
      if (!families.has(style.family)) issues.error('THEME_FONT_UNDECLARED', file, ptr('typography', key, 'family'), `font family "${style.family}" is not shipped in fonts[]`);
    }
    if (!(m.subtitles.style in m.typography)) issues.error('THEME_STYLE_UNKNOWN', file, '/subtitles/style', `typography has no style "${m.subtitles.style}"`);
    await checkAssets(m.assets ?? [], dir, file, '/assets', issues);
  }
  return { manifest: m, dir, file, valid: issues.errors.length === 0, issues: issues.items };
}

export function listThemes(themesDir: string): string[] {
  try {
    return fs.readdirSync(themesDir, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(themesDir, d.name, 'theme.json')))
      .map(d => d.name)
      .sort();
  } catch {
    return [];
  }
}
