// media.sequence through the real Node event path of the audio stage (planAudio → extractEvents, src/audio/pipeline.ts:122-126).
// That path instantiates every template without a browser and with a stub image loader ({ width: 1, height: 1 }).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { extractEvents } from '../src/audio/events.js';
import type { ThemeData } from '../src/runtime/core.js';
import { resolveProject } from '../src/scenes/resolver.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { writePng } from './helpers/agent-png.js';
import { ROOT } from './helpers.js';

let templates: TemplateRegistry;
before(async () => {
  templates = await TemplateRegistry.discover([path.join(ROOT, 'templates')]);
});

/** A minimal project with one media.sequence scene over `count` declared PNG frames. */
function sequenceProject(count: number, width = 64, height = 36): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-seq-events-'));
  fs.mkdirSync(path.join(dir, 'assets', 'frames'), { recursive: true });
  const assets = [];
  for (let n = 1; n <= count; n++) {
    const rel = `assets/frames/frame_${String(n).padStart(4, '0')}.png`;
    const bytes = writePng(path.join(dir, rel), width, height, n);
    assets.push({
      id: `frame-${String(n).padStart(4, '0')}`,
      type: 'image',
      path: rel,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      license: { id: 'LicenseRef-Generated' },
      source: { kind: 'generated', tool: 'test' },
    });
  }
  const project = {
    contract: 'reel.project/v1',
    id: 'media-seq-events',
    title: 'Events path',
    language: 'es',
    output: { width: 1280, height: 720, fps: 24 },
    theme: 'neutral',
    voice: { provider: 'kokoro', voice: 'em_alex', lang: 'es' },
    music: { preset: 'none' },
    sections: [{ id: 'clip', title: 'Clip' }],
    narration: [{ id: 'n1', section: 'clip', text: 'Esta es una demostración de una secuencia de imágenes tridimensionales.' }],
    assets,
  };
  const scenes = {
    contract: 'reel.scenes/v1',
    project: 'media-seq-events',
    scenes: [{
      id: 'sequence',
      section: 'clip',
      template: 'media.sequence@^1.0.0',
      params: { frames: assets.map(a => ({ $asset: a.id })), fps: 24, fit: 'stretch' },
    }],
  };
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2));
  fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify(scenes, null, 2));
  return dir;
}

test('media.sequence goes through the audio stage event path without errors and emits no sound events of its own', async () => {
  const dir = sequenceProject(4);
  try {
    const res = await resolveProject(dir, { templates, themesDir: path.join(ROOT, 'themes') });
    assert.equal(res.ok, true, JSON.stringify(res.issues));
    assert.ok(res.resolved && res.theme);
    const events = await extractEvents(res.resolved, templates, res.theme.manifest as unknown as ThemeData);
    // the engine adds one `scene` event per scene start; the template itself contributes nothing
    assert.deepEqual(events.filter(e => e.type !== 'scene'), []);
    assert.equal(events.filter(e => e.type === 'scene').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid dimensions are still refused on the stub path', async () => {
  const mod = (await import(new URL('../../templates/media.sequence/template.js', import.meta.url).href)) as { default: { create(ctx: unknown): Promise<unknown> } };
  const ref = { asset: 'frame-0001', type: 'image', path: 'assets/frames/frame_0001.png' };
  const ctx = (image: unknown) => ({
    api: 1,
    scene: { id: 's', duration: 2, params: { frames: [ref], fps: 24, fit: 'fps' }, cues: [] },
    frame: { width: 1280, height: 720, scale: 720 / 1080 },
    assets: { image: async () => image, url: () => '' },
    util: {},
    theme: {},
  });
  await assert.rejects(mod.default.create(ctx({ width: 0, height: 0 })), /zero dimensions/);
  await assert.rejects(mod.default.create(ctx({})), /zero dimensions/);
  await assert.doesNotReject(mod.default.create(ctx({ width: 1, height: 1 })));
});
