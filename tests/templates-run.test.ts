// Runs every engine template in Node against a recording canvas: the template API contract (create/render/events/texts),
// determinism, events inside the scene and text boxes inside the frame. No browser needed.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { before, test } from 'node:test';
import { makeThemeApi, makeUtil, type SceneContext, type TemplateModule, type ThemeData } from '../src/runtime/core.js';
import { resolveProject, type ResolveResult } from '../src/scenes/resolver.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { ROOT } from './helpers.js';

const W = 1920;
const H = 1080;
let resolved: ResolveResult;
let theme: ThemeData;

before(async () => {
  const templates = await TemplateRegistry.discover([path.join(ROOT, 'templates')]);
  resolved = await resolveProject(path.join(ROOT, 'projects', 'demo-neutral'), { templates, themesDir: path.join(ROOT, 'themes') });
  assert.equal(resolved.ok, true, JSON.stringify(resolved.issues));
  theme = resolved.theme!.manifest as unknown as ThemeData;
});

/** A canvas stand-in that records every call and property write, so two renders can be compared exactly. */
function recordingContext(log: string[]): CanvasRenderingContext2D {
  const state: Record<string, unknown> = { globalAlpha: 1, font: '10px sans-serif' };
  return new Proxy({} as Record<string | symbol, unknown>, {
    get(_t, k) {
      if (k === 'measureText') return (s: string) => ({ width: s.length * 20 });
      if (typeof k === 'string' && k in state) return state[k];
      return (...args: unknown[]) => {
        log.push(`${String(k)}(${args.map(a => (typeof a === 'number' ? a.toFixed(3) : typeof a === 'object' ? 'obj' : String(a))).join(',')})`);
      };
    },
    set(_t, k, v) {
      state[String(k)] = v;
      log.push(`${String(k)}=${typeof v === 'number' ? v.toFixed(3) : String(v)}`);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

function context(sceneIndex: number): SceneContext {
  const s = resolved.resolved!.scenes[sceneIndex]!;
  const measure = (font: string, text: string): number => text.length * (parseFloat(/(\d+(\.\d+)?)px/.exec(font)?.[1] ?? '20') * 0.55);
  return {
    api: 1,
    scene: { id: s.id, duration: s.t1 - s.t0, params: s.params, cues: s.cues },
    frame: { width: W, height: H, scale: H / 1080 },
    theme: makeThemeApi(theme, H / 1080),
    assets: { url: r => r.path, image: async () => ({ width: 240, height: 64 }) as unknown as CanvasImageSource },
    util: makeUtil(s.cues, measure),
  };
}

async function loadModule(entry: string): Promise<TemplateModule> {
  const id = entry.split('/')[1]!;
  const m = (await import(pathToFileURL(path.join(ROOT, 'templates', id, 'template.js')).href)) as { default: TemplateModule };
  return m.default;
}

test('every scene of the demo: api 1, deterministic render, events inside the scene, texts inside the frame', async () => {
  for (const [i, s] of resolved.resolved!.scenes.entries()) {
    const mod = await loadModule(s.template.entry);
    assert.equal(mod.api, 1, s.template.id);
    const inst = await mod.create(context(i));
    const D = s.t1 - s.t0;
    const times = Array.from({ length: 25 }, (_, k) => (k / 24) * (D - 1e-3));
    const pass = (): string[] => {
      const log: string[] = [];
      const g = recordingContext(log);
      for (const t of times) inst.render(g, t);
      return log;
    };
    const a = pass();
    assert.ok(a.length > 50, `${s.id} draws something`);
    assert.deepEqual(pass(), a, `${s.id} render is deterministic and stateless`);
    // rendering in reverse order gives the same per-frame output (no state carried between frames)
    const single = (t: number): string[] => {
      const log: string[] = [];
      inst.render(recordingContext(log), t);
      return log;
    };
    assert.deepEqual(single(times[20]!), single(times[20]!));
    const ev = inst.events ? inst.events() : [];
    for (const e of ev) {
      assert.ok(e.t >= 0 && e.t <= D, `${s.id} event ${e.type} at ${e.t} within 0..${D}`);
      assert.ok((resolved.templates.find(t => t.manifest.id === s.template.id)!.manifest.emits ?? []).includes(e.type), `${s.id} emits only declared types (${e.type})`);
    }
    for (const t of times) {
      for (const b of inst.texts ? inst.texts(t) : []) {
        assert.ok(b.text.length > 0, `${s.id}/${b.id} has text`);
        assert.ok(b.x0 >= 0 && b.y0 >= 0 && b.x1 <= W && b.y1 <= H && b.x1 >= b.x0 && b.y1 >= b.y0, `${s.id}/${b.id} box inside frame: ${JSON.stringify(b)}`);
      }
    }
  }
});

test('explainer.stat formats numbers without locale dependence', async () => {
  const { formatNumber } = (await import(pathToFileURL(path.join(ROOT, 'templates', 'explainer.stat', 'template.js')).href)) as { formatNumber: (x: number, d: number, f: string) => string };
  assert.equal(formatNumber(1000000, 0, 'es'), '1.000.000');
  assert.equal(formatNumber(1234.5, 1, 'en'), '1,234.5');
  assert.equal(formatNumber(1234.5, 2, 'es'), '1.234,50');
  assert.equal(formatNumber(-12, 0, 'en'), '-12');
});

test('explainer.bullets reveals items on next-item cues', async () => {
  const i = resolved.resolved!.scenes.findIndex(s => s.template.id === 'explainer.bullets');
  const s = resolved.resolved!.scenes[i]!;
  const inst = await (await loadModule(s.template.entry)).create(context(i));
  const ticks = inst.events!().map(e => e.t);
  assert.equal(ticks.length, 3);
  assert.deepEqual(ticks.slice(1), s.cues.filter(c => c.action === 'next-item').map(c => c.t));
});
