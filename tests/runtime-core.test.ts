// Runtime core (pure logic used by the browser player).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyCase, cameraAt, collectEvents, ease, limitRows, makeThemeApi, makeUtil, mapBox, rng, sceneIndexAt, subtitleAt,
  transitionAt, wrapText, type SceneData,
} from '../src/runtime/core.js';

function scene(over: Partial<SceneData> = {}): SceneData {
  return {
    id: 's', section: 'a', t0: 10, t1: 20,
    template: { id: 'x.y', version: '1.0.0', kind: 'canvas2d', api: 1, entry: 'templates/x.y/template.js' },
    params: {}, transition: { in: 'cut', out: 'cut', duration: 1 },
    camera: { zoom: [1, 1], focus: { x: 0.5, y: 0.5 }, ease: 'linear' }, cues: [], sfx: 'auto', ...over,
  };
}

test('easings stay in [0,1] and hit their ends', () => {
  for (const e of ['linear', 'smooth', 'in', 'out', 'in-out'] as const) {
    assert.equal(ease(e, 0), 0);
    assert.equal(ease(e, 1), 1);
    assert.equal(ease(e, -3), 0);
    assert.equal(ease(e, 7), 1);
    for (let x = 0; x <= 1; x += 0.05) assert.ok(ease(e, x) >= 0 && ease(e, x) <= 1);
  }
  assert.equal(ease('in-out', 0.5), 0.5);
});

test('sceneIndexAt: half-open spans, last scene owns the end, -1 before the start', () => {
  const s = [{ t0: 0, t1: 5 }, { t0: 5, t1: 9 }];
  assert.equal(sceneIndexAt(s, 0), 0);
  assert.equal(sceneIndexAt(s, 4.999), 0);
  assert.equal(sceneIndexAt(s, 5), 1);
  assert.equal(sceneIndexAt(s, 9), 1);
  assert.equal(sceneIndexAt(s, 9.5), 1);
  assert.equal(sceneIndexAt([{ t0: 1, t1: 2 }], 0.5), -1);
});

test('transitions: fade in/out, wipe, cut, and CRT names mapped to fade', () => {
  const f = scene({ transition: { in: 'fade', out: 'fade', duration: 1 } });
  assert.equal(transitionAt(f, 10).alpha, 0);
  assert.equal(transitionAt(f, 11).alpha, 1);
  assert.equal(transitionAt(f, 15).alpha, 1);
  assert.equal(transitionAt(f, 20).alpha, 0);
  assert.ok(transitionAt(f, 10.5).alpha > 0 && transitionAt(f, 10.5).alpha < 1);
  const w = scene({ transition: { in: 'wipe', out: 'cut', duration: 2 } });
  assert.equal(transitionAt(w, 10).wipe, 0);
  assert.equal(transitionAt(w, 12).wipe, 1);
  assert.equal(transitionAt(w, 12).alpha, 1);
  const c = scene();
  assert.deepEqual(transitionAt(c, 10), { alpha: 1, wipe: 1 });
  const crt = scene({ transition: { in: 'redraw', out: 'afterglow', duration: 1 } });
  assert.equal(transitionAt(crt, 10).alpha, 0);
  assert.equal(transitionAt(crt, 20).alpha, 0);
  // transition longer than half the scene is capped so the scene is fully visible at its middle
  const short = scene({ t0: 0, t1: 1, transition: { in: 'fade', out: 'fade', duration: 5 } });
  assert.equal(transitionAt(short, 0.5).alpha, 1);
});

test('camera: zoom about the focus keeps the focus point fixed', () => {
  const s = scene({ camera: { zoom: [1, 2], focus: { x: 0.25, y: 0.75 }, ease: 'linear' } });
  const m0 = cameraAt(s, 0, 1920, 1080);
  assert.deepEqual(m0, [1, 0, 0, 1, 0, 0]);
  const m = cameraAt(s, 10, 1920, 1080);
  assert.equal(m[0], 2);
  const p = mapBox({ id: 'p', text: '', x0: 480, y0: 810, x1: 480, y1: 810 }, m);
  assert.equal(p.x0, 480);
  assert.equal(p.y0, 810);
  const half = cameraAt(s, 5, 1920, 1080);
  assert.equal(half[0], 1.5);
  const pan = scene({ camera: { zoom: [1.1, 1.1], focus: { x: 0.4, y: 0.5 }, focusTo: { x: 0.6, y: 0.5 }, ease: 'linear' } });
  assert.notDeepEqual(cameraAt(pan, 0, 100, 100), cameraAt(pan, 10, 100, 100));
});

test('subtitles, wrapping and row limits', () => {
  const subs = [{ t0: 1, t1: 3, text: 'a' }, { t0: 3, t1: 4, text: 'b' }];
  assert.equal(subtitleAt(subs, 0.5), null);
  assert.equal(subtitleAt(subs, 1)!.text, 'a');
  assert.equal(subtitleAt(subs, 3)!.text, 'b');
  assert.equal(subtitleAt(subs, 4), null);
  const measure = (s: string): number => s.length * 10;
  assert.deepEqual(wrapText(measure, 'uno dos tres cuatro', 80), ['uno dos', 'tres', 'cuatro']);
  assert.deepEqual(wrapText(measure, 'supercalifragilistic x', 50), ['supercalifragilistic', 'x']);
  assert.deepEqual(wrapText(measure, '   ', 50), []);
  assert.deepEqual(limitRows(['a', 'b', 'c', 'd'], 2), ['a', 'b c d']);
  assert.deepEqual(limitRows(['a'], 2), ['a']);
});

test('collectEvents: scene starts, sfx filtering, absolute times, sorting, out-of-scene events dropped', () => {
  const a = scene({ id: 'a', t0: 0, t1: 5, sfx: 'auto' });
  const b = scene({ id: 'b', t0: 5, t1: 10, sfx: ['tick'] });
  const c = scene({ id: 'c', t0: 10, t1: 12, sfx: 'none' });
  const ev = collectEvents([a, b, c], [
    [{ t: 1, type: 'whoosh' }, { t: 9, type: 'tick' }, { t: -1, type: 'tick' }],
    [{ t: 2, type: 'tick', item: 0 }, { t: 1, type: 'pop' }],
    [{ t: 0.5, type: 'tick' }],
  ]);
  assert.deepEqual(ev, [
    { t: 0, type: 'scene', scene: 'a', transition: 'cut' },
    { t: 1, type: 'whoosh', scene: 'a' },
    { t: 5, type: 'scene', scene: 'b', transition: 'cut' },
    { t: 7, type: 'tick', item: 0, scene: 'b' },
    { t: 10, type: 'scene', scene: 'c', transition: 'cut' },
  ]);
});

test('seeded rng is deterministic and seed-dependent', () => {
  const a = rng('x');
  const b = rng('x');
  const c = rng('y');
  const sa = [a(), a(), a()];
  assert.deepEqual(sa, [b(), b(), b()]);
  assert.notDeepEqual(sa, [c(), c(), c()]);
  for (const v of sa) assert.ok(v >= 0 && v < 1);
});

test('theme api scales styles to the frame and applies case', () => {
  const t = makeThemeApi({
    id: 'n', palette: { background: '#fff', text: '#000' }, layout: { margin: 0.1, gap: 30, radius: 10 },
    typography: { body: { family: 'Inter', size: 40, weight: 500 }, label: { family: 'Inter', size: 20, case: 'upper' } },
    subtitles: { style: 'body', color: '#fff', bottom: 0.05 },
  }, 2);
  assert.equal(t.style('body').size, 80);
  assert.equal(t.font('body'), '500 80px "Inter"');
  assert.equal(t.layout.gap, 60);
  assert.equal(t.text('label', 'Año'), 'AÑO');
  assert.equal(t.text('body', 'Año'), 'Año');
  assert.equal(t.style('missing').size, 80, 'unknown styles fall back to body');
  assert.equal(applyCase(undefined, 'x'), 'x');
  const u = makeUtil([{ t: 1, action: 'go' }, { t: 3, action: 'go' }], (_f, s) => s.length);
  assert.equal(u.cue('go'), 1);
  assert.equal(u.cue('go', 1), 3);
  assert.equal(u.cue('go', 2), undefined);
  assert.deepEqual(u.wrap('x', 'aa bb cc', 5), ['aa bb', 'cc']);
});
