// Scene Resolver and Stager through their public functions, on the demo project and mutated copies.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { schemaValidator } from '../src/contracts/registry.js';
import { resolveProject, type ResolveResult } from '../src/scenes/resolver.js';
import { STAGE_MANIFEST, writeStage } from '../src/stage/stager.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { estimateTimeline } from '../src/timeline/estimate.js';
import { ROOT, snapshot } from './helpers.js';

const THEMES = path.join(ROOT, 'themes');
const DEMO = path.join(ROOT, 'projects', 'demo-neutral');
let templates: TemplateRegistry;
before(async () => {
  templates = await TemplateRegistry.discover([path.join(ROOT, 'templates')]);
});

const resolve = (dir: string, extra: object = {}): Promise<ResolveResult> => resolveProject(dir, { templates, themesDir: THEMES, ...extra });

function tempDemo(): { dir: string; project: any; scenes: any; save(): void; done(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-demo-'));
  fs.cpSync(DEMO, dir, { recursive: true });
  const t = {
    dir,
    project: JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')),
    scenes: JSON.parse(fs.readFileSync(path.join(dir, 'scenes.json'), 'utf8')),
    save() {
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(t.project));
      fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify(t.scenes));
    },
    done() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return t;
}

const errorCodes = (r: ResolveResult): string[] => r.issues.filter(i => i.severity === 'error').map(i => i.code);

test('demo project resolves to a schema-valid, gap-free sequence', async () => {
  const r = await resolve(DEMO);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.deepEqual(r.issues, []);
  const doc = r.resolved!;
  const v = schemaValidator('resolved', 1);
  assert.equal(v(doc), true, JSON.stringify(v.errors));
  assert.equal(doc.scenes.length, 4);
  assert.equal(doc.scenes[0]!.t0, 0);
  for (let i = 1; i < doc.scenes.length; i++) assert.equal(doc.scenes[i]!.t0, doc.scenes[i - 1]!.t1);
  assert.equal(doc.scenes.at(-1)!.t1, doc.dur);
  assert.equal(doc.timelineSource, 'estimate');
  assert.equal(doc.theme.path, 'themes/neutral');
  assert.equal(doc.subtitles.length, 8);
  assert.deepEqual(r.templates.map(t => t.manifest.id).sort(), ['explainer.bullets', 'explainer.stat', 'explainer.timeline', 'explainer.title']);
});

test('bindings and assets are resolved; asset paths point into the stage', async () => {
  const r = await resolve(DEMO);
  const [portada, momentos, linea, dato] = r.resolved!.scenes;
  assert.equal(portada!.params.title, 'Breve historia de la IA');
  assert.deepEqual(portada!.params.logo, { asset: 'logo', type: 'svg', path: 'project/assets/logo.svg' });
  assert.equal((momentos!.params.items as string[]).length, 3);
  assert.equal((linea!.params.events as unknown[]).length, 5);
  assert.equal(dato!.params.value, 1000000);
  assert.equal(portada!.template.entry, 'templates/explainer.title/template.js');
  assert.ok(!JSON.stringify(r.resolved).includes('$bind') && !JSON.stringify(r.resolved).includes('$asset'), 'nothing left to resolve');
});

test('cues become scene-local seconds; camera and transitions get defaults', async () => {
  const r = await resolve(DEMO);
  const tl = r.timeline!;
  const [portada, momentos, linea, dato] = r.resolved!.scenes;
  const i2 = tl.lines.find(l => l.id === 'i2')!;
  assert.deepEqual(portada!.cues, [{ t: Math.round((i2.t0 - portada!.t0) * 1000) / 1000, action: 'emphasize' }]);
  assert.equal(momentos!.cues.length, 2);
  assert.ok(momentos!.cues[0]!.t < momentos!.cues[1]!.t);
  assert.deepEqual(portada!.camera.zoom, [1, 1.04]);
  assert.ok(linea!.camera.focusTo, 'pan moves the focus');
  assert.deepEqual(dato!.camera, { zoom: [1, 1], focus: { x: 0.5, y: 0.5 }, ease: 'smooth' });
  assert.deepEqual(momentos!.transition, { in: 'wipe', out: 'fade', duration: 0.5 }, 'theme default duration');
  assert.equal(dato!.sfx, 'auto');
});

test('a measured timeline replaces the estimate', async () => {
  const p = JSON.parse(fs.readFileSync(path.join(DEMO, 'project.json'), 'utf8'));
  const tl = estimateTimeline(p);
  const stretched = { ...tl, source: 'voice' as const, dur: tl.dur * 2, sections: tl.sections.map(s => ({ ...s, t0: s.t0 * 2, t1: s.t1 * 2 })), lines: tl.lines.map(l => ({ ...l, t0: l.t0 * 2, t1: l.t1 * 2 })) };
  const r = await resolve(DEMO, { timeline: stretched });
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.resolved!.timelineSource, 'voice');
  assert.equal(r.resolved!.dur, stretched.dur);
});

test('validation errors stop resolution and are returned as is', async () => {
  const t = tempDemo();
  try {
    t.scenes.scenes[0].params.title = { $bind: 'content.nope' };
    t.save();
    const r = await resolve(t.dir);
    assert.equal(r.ok, false);
    assert.deepEqual(errorCodes(r), ['BIND_UNRESOLVED']);
    assert.equal(r.resolved, undefined);
  } finally {
    t.done();
  }
});

test('an unknown theme is an error when resolving (a warning when only validating)', async () => {
  const t = tempDemo();
  try {
    t.project.theme = 'nope';
    t.save();
    const r = await resolve(t.dir);
    assert.deepEqual(errorCodes(r), ['THEME_UNKNOWN']);
    assert.ok(r.validation.ok);
  } finally {
    t.done();
  }
});

test('anchor offsets that collapse or invert a scene are caught with real times', async () => {
  const t = tempDemo();
  try {
    // split "momentos" at m2+30 s: symbolically valid (tiles, ordered), but the section ends long before that
    const first = t.scenes.scenes[1];
    first.to = 'm2+30';
    first.cues = [];
    t.scenes.scenes.splice(2, 0, { id: 'momentos-b', section: 'momentos', from: 'm2+30', template: 'explainer.stat', params: { value: 3, label: 'hitos' } });
    t.save();
    const r = await resolve(t.dir);
    assert.ok(r.validation.ok, JSON.stringify(r.validation.issues));
    assert.equal(r.ok, false);
    assert.ok(errorCodes(r).includes('SCENE_EMPTY'), JSON.stringify(r.issues));
  } finally {
    t.done();
  }
});

test('a timeline missing a line or for another project is rejected', async () => {
  const p = JSON.parse(fs.readFileSync(path.join(DEMO, 'project.json'), 'utf8'));
  const tl = estimateTimeline(p);
  const r1 = await resolve(DEMO, { timeline: { ...tl, lines: tl.lines.slice(1) } });
  assert.deepEqual(errorCodes(r1), ['TIMELINE_LINE']);
  const r2 = await resolve(DEMO, { timeline: { ...tl, project: 'other' } });
  assert.deepEqual(errorCodes(r2), ['TIMELINE_PROJECT']);
  const r3 = await resolve(DEMO, { timeline: { ...tl, dur: -1 } });
  assert.deepEqual([...new Set(errorCodes(r3))], ['TIMELINE_INVALID']);
});

test('resolution never writes into the project folder', async () => {
  const before = snapshot(DEMO);
  await resolve(DEMO);
  assert.deepEqual(snapshot(DEMO), before);
});

// ---------- stager ----------

test('stage: runnable folder with index.html, runtime, used templates, theme, assets and data', async () => {
  const r = await resolve(DEMO);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-stage-'));
  try {
    const m = writeStage(r, path.join(out, 'stage'));
    const dir = path.join(out, 'stage');
    for (const f of ['index.html', 'runtime/player.js', 'runtime/core.js', 'data/resolved.json', 'data/timeline.json', 'themes/neutral/theme.json',
      'themes/neutral/fonts/Inter.ttf', 'project/assets/logo.svg', 'templates/explainer.title/template.js', 'templates/explainer.stat/template.json']) {
      assert.ok(fs.existsSync(path.join(dir, f)), `missing ${f}`);
    }
    assert.match(fs.readFileSync(path.join(dir, 'index.html'), 'utf8'), /<script type="module" src="runtime\/player\.js">/);
    assert.equal(m.contract, 'reel.stage/v1');
    assert.equal(m.scenes, 4);
    for (const f of m.files) {
      const buf = fs.readFileSync(path.join(dir, f.path));
      assert.equal(createHash('sha256').update(buf).digest('hex'), f.sha256, f.path);
    }
    assert.ok(!m.files.some(f => f.path === STAGE_MANIFEST));
    // only the templates the project uses are copied
    assert.deepEqual(fs.readdirSync(path.join(dir, 'templates')).sort(), ['explainer.bullets', 'explainer.stat', 'explainer.timeline', 'explainer.title']);
    // the same inputs give the same stage (cache key material for phase 5)
    const again = writeStage(r, path.join(out, 'stage'));
    assert.deepEqual(again.files, m.files);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('stage refuses a non-empty folder that is not a previous stage, and leaves it untouched', async () => {
  const r = await resolve(DEMO);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-stage-refuse-'));
  try {
    fs.writeFileSync(path.join(out, 'precious.txt'), 'keep me');
    assert.throws(() => writeStage(r, out), /refusing to write the stage/);
    assert.deepEqual(fs.readdirSync(out), ['precious.txt']);
    assert.equal(fs.readFileSync(path.join(out, 'precious.txt'), 'utf8'), 'keep me');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('stage refuses an unresolved project', async () => {
  assert.throws(() => writeStage({ ok: false, issues: [], templates: [] } as unknown as ResolveResult, os.tmpdir()), /did not resolve/);
});

test('only assets referenced by scenes reach resolved.json and the stage; changing an unused asset leaves the stage identical', async () => {
  const t = tempDemo();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-stage-assets-'));
  try {
    fs.writeFileSync(path.join(t.dir, 'assets', 'bed.wav'), Buffer.from('RIFF-not-really-audio-1'));
    const shaOf = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    t.project.assets.push({ id: 'bed', type: 'audio', path: 'assets/bed.wav', sha256: shaOf(path.join(t.dir, 'assets', 'bed.wav')), license: { id: 'LicenseRef-Own' }, source: { kind: 'own' } });
    t.project.music = { preset: 'asset', asset: 'bed' };
    t.save();
    const r1 = await resolve(t.dir);
    assert.equal(r1.ok, true, JSON.stringify(r1.issues));
    assert.deepEqual(r1.resolved!.assets.map(a => a.id), ['logo'], 'only the logo is used by a scene');
    const m1 = writeStage(r1, path.join(out, 's1'));
    assert.ok(!m1.files.some(f => f.path.includes('bed.wav')), 'music is not copied into the stage');
    // change only the music file
    fs.writeFileSync(path.join(t.dir, 'assets', 'bed.wav'), Buffer.from('RIFF-not-really-audio-2'));
    t.project.assets[1].sha256 = shaOf(path.join(t.dir, 'assets', 'bed.wav'));
    t.save();
    const m2 = writeStage(await resolve(t.dir), path.join(out, 's2'));
    assert.deepEqual(m2.files, m1.files, 'stage bytes identical → the render stays valid');
  } finally {
    t.done();
    fs.rmSync(out, { recursive: true, force: true });
  }
});
