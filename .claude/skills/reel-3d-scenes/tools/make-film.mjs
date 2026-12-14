// One command from a film folder (film.py + film.json) to a produced MP4.
//   node make-film.mjs <film dir> [--preview <every N frames>] [--no-produce] [--allow-clashes]
// Steps: voice timeline → clash check → Blender frames → labels → project manifests → reel produce.
// --preview renders one frame in N, labels it and writes contact sheets instead of producing: look at them first.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tools = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(tools, '..', '..', '..', '..');
const args = process.argv.slice(2);
const filmDir = path.resolve(args[0] ?? '');
const preview = args.includes('--preview') ? Number(args[args.indexOf('--preview') + 1]) : 0;
const filmJson = path.join(filmDir, 'film.json');
const filmPy = path.join(filmDir, 'film.py');
if (!fs.existsSync(filmJson) || !fs.existsSync(filmPy)) { console.error('usage: node make-film.mjs <film dir with film.py and film.json> [--preview N] [--no-produce]'); process.exit(2); }
const film = JSON.parse(fs.readFileSync(filmJson, 'utf8'));
const id = film.project.id;
const projectDir = path.join(root, 'projects', id);
const work = path.join(root, 'build', 'films', id);
const timeline = path.join(root, 'build', id, 'voice', 'timeline.json');
const reel = path.join(root, 'dist', 'src', 'cli', 'reel.js');

const first = list => list.find(p => p && fs.existsSync(p));
const blender = first([process.env.REEL_BLENDER, path.join(root, '.tools', 'win', 'blender', 'blender.exe'), path.join(root, '.tools', 'linux', 'blender', 'blender'),
  ...['5.3', '5.2', '5.1', '5.0', '4.5'].map(v => `C:/Program Files/Blender Foundation/Blender ${v}/blender.exe`), '/usr/bin/blender']);
const python = first([process.env.REEL_LEMO_PYTHON, path.join(root, '.venv-lemo-win', 'Scripts', 'python.exe'), path.join(root, '.venv-lemo-linux', 'bin', 'python')]);
if (!blender) { console.error('Blender not found: set REEL_BLENDER'); process.exit(2); }
if (!python) { console.error('Python with Pillow not found: set REEL_LEMO_PYTHON'); process.exit(2); }

function run(cmd, argv, label) {
  console.log(`▸ ${label}`);
  const r = spawnSync(cmd, argv, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } });
  if (r.status !== 0) { console.error((r.stdout + r.stderr).split('\n').slice(-25).join('\n')); console.error(`✗ ${label} failed (exit ${r.status})`); process.exit(1); }
  return r.stdout;
}
const writeJson = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n'); };
const manifest = (assets, scenes) => {
  writeJson(path.join(projectDir, 'project.json'), { $schema: '../../schemas/v1/project.schema.json', contract: 'reel.project/v1', ...film.project, content: {}, assets });
  writeJson(path.join(projectDir, 'scenes.json'), { $schema: '../../schemas/v1/scenes.schema.json', contract: 'reel.scenes/v1', project: id, scenes });
};

// 1. Voice timeline. The frames depend on it, so the project first exists with placeholder title scenes.
manifest([], film.project.sections.map(s => ({ id: s.id, section: s.id, template: 'explainer.title@^1.0.0', params: { title: s.title } })));
run(process.execPath, [reel, 'voice', id], 'voice timeline');

// 2. Blender frames. A stamp of every input wipes stale frames, so a changed script or timing never mixes with old ones.
const stamp = crypto.createHash('sha256');
for (const f of [filmPy, filmJson, timeline, path.join(tools, 'reelkit.py'), path.join(tools, 'reelplan.py')]) stamp.update(fs.readFileSync(f));
const raw = path.join(work, preview ? 'preview-raw' : 'raw');
const stampFile = path.join(raw, '.stamp');
const digest = stamp.digest('hex') + (preview ? `-step${preview}` : '');
if (!fs.existsSync(stampFile) || fs.readFileSync(stampFile, 'utf8') !== digest) fs.rmSync(raw, { recursive: true, force: true });
fs.mkdirSync(raw, { recursive: true });
fs.writeFileSync(stampFile, digest);
const sections = film.project.sections.map(s => s.id);

// 2a. Clash check: solids that pass through each other are an animation bug. Stop unless told otherwise.
{
  console.log('▸ clash check');
  const r = spawnSync(blender, ['-b', '--factory-startup', '-P', filmPy, '--', '--timeline', timeline, '--film', filmJson, '--check'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const text = (r.stdout ?? '') + (r.stderr ?? '');
  fs.writeFileSync(path.join(work, 'check.log'), text);
  if (!text.includes('REEL_DONE')) { console.error(text.split('\n').filter(l => /Error|Traceback|File "/.test(l)).slice(-8).join('\n')); console.error(`✗ clash check failed to run (see build/films/${id}/check.log)`); process.exit(1); }
  const found = text.split('\n').filter(l => l.startsWith('REEL_CLASH '));
  for (const l of found) console.log('  ' + l.slice(11));
  console.log(found.length ? `  ${found.length} pair(s) interpenetrate` : '  no solids pass through each other');
  if (found.length && !args.includes('--allow-clashes')) { console.error('✗ fix the shots (or declare intended contact with touch()), or pass --allow-clashes'); process.exit(1); }
}
const halves = [sections.filter((_, i) => i % 2 === 0), sections.filter((_, i) => i % 2 === 1)].filter(h => h.length);
console.log(`▸ Blender render (${halves.length} processes${preview ? `, 1 frame in ${preview}` : ''})`);
await Promise.all(halves.map((half, i) => new Promise((resolve, reject) => {
  const log = fs.openSync(path.join(work, `render-${i}.log`), 'w');
  const child = spawn(blender, ['-b', '--factory-startup', '-P', filmPy, '--', '--timeline', timeline, '--film', filmJson, '--out', raw,
    '--sections', half.join(','), ...(preview ? ['--step', String(preview)] : [])], { cwd: root, stdio: ['ignore', log, log] });
  child.on('exit', code => {
    const text = fs.readFileSync(path.join(work, `render-${i}.log`), 'utf8');
    if (code === 0 && text.includes('REEL_DONE')) resolve();
    else reject(new Error(`Blender failed (see build/films/${id}/render-${i}.log):\n${text.split('\n').filter(l => /Error|Traceback|File "/.test(l)).slice(-8).join('\n')}`));
  });
}))).catch(e => { console.error(`✗ ${e.message}`); process.exit(1); });

// 3. Labels.
const frames = preview ? path.join(work, 'preview') : path.join(projectDir, 'assets', 'frames');
fs.rmSync(frames, { recursive: true, force: true });
console.log(run(python, ['-I', path.join(tools, 'overlay.py'), timeline, filmJson, raw, frames, root], 'labels').trim());

if (preview) {
  for (const s of sections) {
    const files = fs.readdirSync(path.join(frames, s)).filter(f => f.endsWith('.jpg')).sort().map(f => path.join(frames, s, f));
    if (files.length) console.log(run(python, ['-I', path.join(tools, 'sheet.py'), path.join(work, `sheet-${s}.jpg`), '2', ...files], `contact sheet ${s}`).trim());
  }
  manifest([], film.project.sections.map(s => ({ id: s.id, section: s.id, template: 'explainer.title@^1.0.0', params: { title: s.title } })));
  console.log('Preview only: look at the contact sheets, then run again without --preview.');
  process.exit(0);
}

// 4. Project manifests: one media.sequence scene per section, every frame a hashed asset.
const version = (spawnSync(blender, ['--version'], { encoding: 'utf8' }).stdout.match(/Blender (\S+)/) ?? [])[1] ?? 'unknown';
const assets = [];
const scenes = [];
for (const s of sections) {
  const refs = [];
  for (const file of fs.readdirSync(path.join(frames, s)).filter(f => f.endsWith('.jpg')).sort()) {
    const rel = `assets/frames/${s}/${file}`;
    const assetId = `${s}-${path.basename(file, '.jpg')}`;
    assets.push({ id: assetId, type: 'image', path: rel, sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(projectDir, rel))).digest('hex'),
      license: { id: 'LicenseRef-Generated' }, source: { kind: 'generated', tool: `Blender ${version} Eevee, ${path.relative(root, filmPy).replaceAll('\\', '/')} + reel-3d-scenes kit` } });
    refs.push({ $asset: assetId });
  }
  scenes.push({ id: s, section: s, template: 'media.sequence@^1.0.0', params: { frames: refs, fps: 24, fit: 'stretch', scale: 'cover' }, transition: { in: 'fade', out: 'fade', duration: 0.4 } });
}
manifest(assets, scenes);
console.log(`▸ project ${id}: ${assets.length} frames in ${scenes.length} scenes`);

// 5. Produce.
if (args.includes('--no-produce')) process.exit(0);
// The engine's stage cache keys on asset paths, not their bytes: regenerated frames at the same paths would be
// skipped as up to date. Forcing the stage makes render, mux and QC follow.
console.log(run(process.execPath, [reel, 'produce', id, '--force', 'stage'], 'reel produce').trim());
console.log(run(process.execPath, [reel, 'report', id], 'report').split('\n')[0]);
