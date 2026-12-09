// Stager: turns a ResolveResult into a self-contained folder that any renderer honouring the page contract
// (window.READY/DUR/EV/TEXTS/render) can open: index.html + runtime + used templates + theme + project assets + data.
// Only copies; never touches the project, the templates or the theme sources.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EngineError } from '../shared/errors.js';
import { STAGE_PATHS, type ResolveResult } from '../scenes/resolver.js';

export const STAGE_MANIFEST = 'stage.json';

export interface StageFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface StageManifest {
  contract: 'reel.stage/v1';
  project: string;
  dur: number;
  scenes: number;
  templates: Array<{ id: string; version: string }>;
  theme: { id: string; version: string };
  /** Every file in the stage except stage.json itself, sorted by path. */
  files: StageFile[];
}

/** Folder holding the compiled browser runtime (dist/src/runtime). */
export function runtimeDir(): string {
  return path.resolve(import.meta.dirname, '..', 'runtime');
}

const INDEX_HTML = `<!doctype html>
<html lang="{{LANG}}">
<head>
<meta charset="utf-8">
<title>{{TITLE}}</title>
<style>html,body{margin:0;padding:0;background:#000;overflow:hidden}canvas{display:block}</style>
</head>
<body>
<canvas id="reel"></canvas>
<script type="module" src="${STAGE_PATHS.runtime}/player.js"></script>
</body>
</html>
`;

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function copyTree(src: string, dst: string, filter: (rel: string) => boolean = () => true): void {
  for (const ent of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!ent.isFile()) continue;
    const abs = path.join(ent.parentPath, ent.name);
    const rel = path.relative(src, abs);
    if (!filter(rel)) continue;
    fs.mkdirSync(path.dirname(path.join(dst, rel)), { recursive: true });
    fs.copyFileSync(abs, path.join(dst, rel));
  }
}

function listFiles(dir: string): StageFile[] {
  const out: StageFile[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!ent.isFile()) continue;
    const abs = path.join(ent.parentPath, ent.name);
    const rel = path.relative(dir, abs).split(path.sep).join('/');
    if (rel === STAGE_MANIFEST) continue;
    const buf = fs.readFileSync(abs);
    out.push({ path: rel, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Writes the stage into `outDir`. The folder must be absent, empty, or a previous stage (has stage.json):
 * anything else is refused so a wrong --out never deletes user files.
 */
export function writeStage(r: ResolveResult, outDir: string): StageManifest {
  if (!r.ok || !r.resolved || !r.theme || !r.project) throw new EngineError('USAGE', 'cannot stage a project that did not resolve');
  const dir = path.resolve(outDir);
  if (fs.existsSync(dir)) {
    const entries = fs.readdirSync(dir);
    if (entries.length && !entries.includes(STAGE_MANIFEST)) {
      throw new EngineError('USAGE', `refusing to write the stage into ${dir}: it is not empty and not a previous stage`, 'choose an empty folder or the default build/<project>/stage');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const rt = runtimeDir();
  for (const f of ['player.js', 'core.js']) {
    if (!fs.existsSync(path.join(rt, f))) throw new EngineError('USAGE', `runtime file missing: ${path.join(rt, f)}`, 'run npm run build');
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), INDEX_HTML.replace('{{LANG}}', escapeHtml(r.project.language)).replace('{{TITLE}}', escapeHtml(r.project.title)));
  copyTree(rt, path.join(dir, STAGE_PATHS.runtime), rel => /^(player|core)\.js$/.test(rel));
  for (const t of r.templates) copyTree(t.dir, path.join(dir, STAGE_PATHS.templates, t.manifest.id));
  copyTree(r.theme.dir, path.join(dir, STAGE_PATHS.themes, r.theme.manifest.id));
  // only the assets the scenes use (resolved.assets); others (music, recordings) stay out of the visual stage
  const used = new Set(r.resolved.assets.map(a => a.id));
  for (const a of (r.project.assets ?? []).filter(x => used.has(x.id))) {
    const dst = path.join(dir, STAGE_PATHS.project, a.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(r.projectDir, a.path), dst);
  }
  fs.mkdirSync(path.join(dir, STAGE_PATHS.data), { recursive: true });
  fs.writeFileSync(path.join(dir, STAGE_PATHS.data, 'resolved.json'), JSON.stringify(r.resolved, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, STAGE_PATHS.data, 'timeline.json'), JSON.stringify(r.timeline, null, 2) + '\n');
  const manifest: StageManifest = {
    contract: 'reel.stage/v1',
    project: r.project.id,
    dur: r.resolved.dur,
    scenes: r.resolved.scenes.length,
    templates: r.templates.map(t => ({ id: t.manifest.id, version: t.manifest.version })).sort((a, b) => a.id.localeCompare(b.id)),
    theme: { id: r.theme.manifest.id, version: r.theme.manifest.version },
    files: listFiles(dir),
  };
  fs.writeFileSync(path.join(dir, STAGE_MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}
