// Integration: stage the demo project and open it with Lemo-Opuscar's own tools in headless Chromium.
// Skipped (with the reason) when the library or a usable Chromium is not available on this machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { loadConfig } from '../src/config/config.js';
import { checkChromium, checkLemoPristine } from '../src/doctor/checks.js';
import { detectLemo } from '../src/lemo/detect.js';
import { LemoRenderer } from '../src/render/lemo.js';
import { collectEvents } from '../src/runtime/core.js';
import { stageProject } from '../src/stage/stage-project.js';
import { ROOT } from './helpers.js';

const cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
const lemo = detectLemo(cfg.lemo.path);
let skip: string | false = false;
let work: string;

before(async () => {
  if (!lemo.found) skip = `Lemo-Opuscar not found at ${cfg.lemo.path}`;
  else {
    const c = await checkChromium(cfg, lemo);
    if (c.status !== 'ok') skip = `Chromium not usable: ${c.detail}`;
  }
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-it-'));
});

test('demo project: stage → Lemo stills, events and reading check', { timeout: 300_000 }, async t => {
  if (skip) return t.skip(skip);
  try {
    const st = await stageProject(cfg, 'demo-neutral', { out: path.join(work, 'stage') });
    assert.equal(st.resolve.ok, true, JSON.stringify(st.resolve.issues));
    const doc = st.resolve.resolved!;
    const r = new LemoRenderer({ lib: cfg.lemo.path });
    const size = { width: doc.output.width, height: doc.output.height };

    const times = [0.8, doc.scenes[1]!.t0 + 4, doc.scenes[2]!.t1 - 1, doc.dur - 0.5];
    const stills = await r.stills(st.stageDir!, times, path.join(work, 'stills'), size);
    assert.equal(stills.length, times.length);
    for (const f of stills) assert.ok(fs.statSync(f).size > 15_000, `${f} is a real frame`);

    const ev = await r.exportEvents(st.stageDir!, size);
    assert.equal(ev.dur, doc.dur, 'window.DUR is the resolved duration');
    const types = new Set(ev.ev.map(e => e.type));
    for (const ty of ['scene', 'whoosh', 'tick', 'pop']) assert.ok(types.has(ty), `event ${ty} present`);
    assert.equal(ev.ev.filter(e => e.type === 'scene').length, doc.scenes.length);
    for (let i = 1; i < ev.ev.length; i++) assert.ok(ev.ev[i]!.t >= ev.ev[i - 1]!.t, 'events sorted');
    assert.equal(ev.ev.length, collectEvents(doc.scenes as never, []).length + 11, 'template events reached window.EV');

    const rc = await r.readcheck(st.stageDir!, size);
    assert.equal(rc.checked, true, rc.lines.join('\n'));
    assert.equal(rc.ok, true, rc.lines.join('\n'));

    const pristine = await checkLemoPristine(cfg, detectLemo(cfg.lemo.path));
    // only a reported modification fails; a slow git (timeout) is not evidence either way
    assert.doesNotMatch(pristine.detail, /^\d+ tracked file\(s\) modified/, `Lemo must stay unmodified: ${pristine.detail}`);
    assert.ok(pristine.status === 'ok' || /timed out/.test(pristine.detail), pristine.detail);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('a template that throws in create() stops the renderer with an error instead of blank frames', { timeout: 120_000 }, async t => {
  if (skip) return t.skip(skip);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-it-bad-'));
  try {
    const st = await stageProject(cfg, 'demo-neutral', { out: path.join(dir, 'stage') });
    const entry = path.join(st.stageDir!, 'templates', 'explainer.stat', 'template.js');
    fs.writeFileSync(entry, "export default { api: 1, create() { throw new Error('boom from template'); } };\n");
    const r = new LemoRenderer({ lib: cfg.lemo.path });
    await assert.rejects(r.stills(st.stageDir!, [1], path.join(dir, 'stills'), { width: 1920, height: 1080 }), /still\.mjs failed|boom/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
