// Timeline estimate, themes, template registry.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { schemaValidator } from '../src/contracts/registry.js';
import type { Project } from '../src/contracts/types.js';
import { loadTheme, listThemes } from '../src/themes/registry.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { estimateLineSeconds, estimateTimeline } from '../src/timeline/estimate.js';
import { FIXTURE_TEMPLATES, ROOT } from './helpers.js';

const THEMES = path.join(ROOT, 'themes');
const TEMPLATES = path.join(ROOT, 'templates');
const demo = (): Project => JSON.parse(fs.readFileSync(path.join(ROOT, 'projects', 'demo-neutral', 'project.json'), 'utf8'));

// ---------- timeline estimate ----------

test('estimated timeline is schema-valid, ordered and deterministic', () => {
  const p = demo();
  const t = estimateTimeline(p);
  const v = schemaValidator('timeline', 1);
  assert.equal(v(t), true, JSON.stringify(v.errors));
  assert.equal(t.source, 'estimate');
  assert.deepEqual(t.sections.map(s => s.id), p.sections.map(s => s.id));
  assert.deepEqual(t.lines.map(l => l.id), p.narration.map(l => l.id));
  for (let i = 1; i < t.lines.length; i++) assert.ok(t.lines[i]!.t0 > t.lines[i - 1]!.t1);
  for (let i = 1; i < t.sections.length; i++) assert.equal(t.sections[i]!.t0, t.sections[i - 1]!.t1);
  assert.equal(t.sections[0]!.t0, 0);
  assert.equal(t.sections.at(-1)!.t1, t.dur);
  for (const l of t.lines) {
    const s = t.sections.find(x => x.id === l.section)!;
    assert.ok(l.t0 >= s.t0 && l.t1 <= s.t1, `${l.id} inside ${s.id}`);
  }
  for (let i = 1; i < t.subtitles.length; i++) assert.ok(t.subtitles[i]!.t0 >= t.subtitles[i - 1]!.t1, 'cues never overlap');
  assert.deepEqual(estimateTimeline(p), t);
});

test('silent sections take their duration; "say" drives the estimate', () => {
  const p = demo();
  p.sections.push({ id: 'cierre', duration: 3 });
  const t = estimateTimeline(p);
  const s = t.sections.find(x => x.id === 'cierre')!;
  // the last section also absorbs the final hold (timing.endHold)
  assert.equal(Math.round((s.t1 - s.t0) * 1000) / 1000, 3 + (p.timing?.endHold ?? 1.5));
  assert.ok(estimateLineSeconds('uno dos tres cuatro cinco seis', 2, 1) > estimateLineSeconds('uno dos', 2, 1));
  assert.equal(estimateLineSeconds('sí', 2.6, 1.2), 1.2);
});

// ---------- themes ----------

test('the neutral theme is valid: fonts shipped, hashes and licences OK', async () => {
  const t = await loadTheme(THEMES, 'neutral');
  assert.ok(t);
  assert.deepEqual(t.issues, []);
  assert.equal(t.valid, true);
  assert.equal(t.manifest.fonts[0]!.family, 'Inter');
  assert.deepEqual(listThemes(THEMES), ['neutral']);
  assert.equal(await loadTheme(THEMES, 'nope'), null);
});

async function brokenTheme(mutate: (j: Record<string, any>, dir: string) => void): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-theme-'));
  try {
    fs.cpSync(path.join(THEMES, 'neutral'), path.join(dir, 'neutral'), { recursive: true });
    const f = path.join(dir, 'neutral', 'theme.json');
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    mutate(j, path.join(dir, 'neutral'));
    fs.writeFileSync(f, JSON.stringify(j));
    const t = await loadTheme(dir, 'neutral');
    assert.equal(t!.valid, false);
    return t!.issues.filter(i => i.severity === 'error').map(i => `${i.code}${i.pointer}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('theme errors: undeclared family, unknown subtitle style, font asset, hash, folder, schema', async () => {
  assert.deepEqual(await brokenTheme(j => { j.typography.body.family = 'Arial'; }), ['THEME_FONT_UNDECLARED/typography/body/family']);
  assert.deepEqual(await brokenTheme(j => { j.subtitles.style = 'huge'; }), ['THEME_STYLE_UNKNOWN/subtitles/style']);
  assert.deepEqual(await brokenTheme(j => { j.fonts[0].asset = 'inter-license'; }), ['THEME_FONT_ASSET/fonts/0/asset']);
  assert.deepEqual(await brokenTheme((_j, d) => fs.appendFileSync(path.join(d, 'fonts', 'Inter.ttf'), 'x')), ['ASSET_HASH_MISMATCH/assets/0/sha256']);
  assert.deepEqual(await brokenTheme(j => { j.id = 'other'; }), ['THEME_FOLDER_MISMATCH/id']);
  assert.deepEqual(await brokenTheme(j => { j.palette.text = 'black'; }), ['SCHEMA/palette/text']);
  assert.deepEqual(await brokenTheme(j => { j.contract = 'reel.theme/v2'; }), ['CONTRACT_UNSUPPORTED/contract']);
});

// ---------- template registry ----------

test('the engine templates are discovered, valid, canvas2d and on runtime api 1', async () => {
  const reg = await TemplateRegistry.discover([TEMPLATES]);
  assert.deepEqual(reg.issues, []);
  const list = reg.list();
  assert.deepEqual(list.map(t => t.id), ['explainer.bullets', 'explainer.stat', 'explainer.timeline', 'explainer.title', 'media.sequence']);
  for (const t of list) {
    assert.equal(t.valid, true, `${t.id}: ${JSON.stringify(reg.issuesOf(t.id))}`);
    assert.equal(t.kind, 'canvas2d');
    assert.equal(t.api, 1);
    assert.ok(fs.existsSync(path.join(t.dir, 'template.js')));
  }
});

test('lookup by reference: version ranges and failure codes', async () => {
  const reg = await TemplateRegistry.discover([TEMPLATES, FIXTURE_TEMPLATES.replace('templates', 'templates-none')]);
  const ok = reg.get('explainer.title@^1.0.0');
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && reg.entryPath(ok.template), path.join(TEMPLATES, 'explainer.title', 'template.js'));
  assert.deepEqual(pick(reg.get('explainer.title@^2')), 'TEMPLATE_VERSION');
  assert.deepEqual(pick(reg.get('explainer.nope')), 'TEMPLATE_UNKNOWN');
  assert.equal(reg.issues[0]?.code, 'TEMPLATES_DIR_MISSING');
});

function pick(l: ReturnType<TemplateRegistry['get']>): string {
  return l.ok ? 'OK' : l.code;
}

test('several roots merge; a duplicate id across roots is an error and the first root wins', async () => {
  const reg = await TemplateRegistry.discover([FIXTURE_TEMPLATES, TEMPLATES]);
  const dups = reg.issues.filter(i => i.code === 'TEMPLATE_DUPLICATE').map(i => i.message);
  assert.equal(dups.length, 3, JSON.stringify(dups));
  const title = reg.get('explainer.title');
  assert.equal(title.ok && title.template.manifest.version, '1.2.0', 'fixture root registered first');
  assert.equal(pick(reg.get('broken.manifest')), 'TEMPLATE_INVALID');
  const added = await (await TemplateRegistry.discover([])).register(TEMPLATES);
  assert.equal(added.length, 5);
});
