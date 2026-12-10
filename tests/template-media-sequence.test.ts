import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ROOT } from './helpers.js';

type Module = {
  frameIndex(t: number, options: { count: number; fps: number; fit: 'fps' | 'stretch' | 'loop'; offset: number; duration: number }): number;
  default: { create(ctx: any): Promise<{ render(g: any, t: number): void; texts(): unknown[] }> };
};

const modulePath = pathToFileURL(path.join(ROOT, 'templates/media.sequence/template.js')).href;

test('frameIndex maps fps, stretch, loop, and clamped boundaries', async () => {
  const { frameIndex } = await import(modulePath) as Module;
  const base = { count: 4, fps: 24, offset: 0, duration: 1 };
  assert.deepEqual([0, 1 / 24, 2 / 24, 3 / 24, 2].map(t => frameIndex(t, { ...base, fit: 'fps' })), [0, 1, 2, 3, 3]);
  assert.equal(frameIndex(0.5, { ...base, fit: 'stretch' }), 2);
  assert.equal(frameIndex(0.5, { ...base, fit: 'loop' }), 0);
  assert.equal(frameIndex(0, { ...base, fit: 'fps', offset: 1 }), 0);
  assert.equal(frameIndex(1 / 24, { ...base, fit: 'fps', offset: 1 }), 0);
  assert.equal(frameIndex(2 / 24 + 1, { ...base, fit: 'fps', offset: 1 }), 2);
  assert.equal(frameIndex(100, { ...base, count: 1, fit: 'loop' }), 0);
  const sequence = { count: 240, fps: 24, offset: 0, duration: 10, fit: 'fps' as const };
  for (let k = 0; k <= 239; k += 1) {
    assert.equal(frameIndex(k / 24, sequence), k, `full precision frame ${k}`);
    assert.equal(frameIndex(Number((k / 24).toFixed(5)), sequence), k, `five-decimal frame ${k}`);
    if (k > 0) assert.equal(frameIndex(k / 24 - 0.5 / 24, sequence), k - 1, `before frame ${k}`);
  }
});

test('create preloads every image and rejects invalid type, dimensions, or empty images', async () => {
  const { default: template } = await import(modulePath) as Module;
  const create = (refs: any[], images: any[]) => template.create({
    scene: { params: { frames: refs, fps: 24, fit: 'fps', offset: 0, scale: 'contain' }, duration: 1 },
    frame: { width: 64, height: 36 },
    assets: { image: async (_ref: unknown) => images.shift() },
  });
  const refs = [{ type: 'image', asset: 'a', path: 'a.png' }];
  const ready = await create(refs, [{ naturalWidth: 64, naturalHeight: 36, width: 64, height: 36 }]);
  assert.deepEqual(ready.texts(), []);
  await assert.rejects(create([{ type: 'audio' }], [{}]), /frame 1/);
  await assert.rejects(template.create({ scene: { params: { frames: refs }, duration: 1 }, frame: { width: 64, height: 36 }, assets: { image: async () => { throw new Error('load failed'); } } }), /frame 1.*load failed/);
  await assert.rejects(create([...refs, { ...refs[0], asset: 'b' }], [
    { naturalWidth: 64, naturalHeight: 36 }, { naturalWidth: 32, naturalHeight: 18 },
  ]), /frame 2/);
  await assert.rejects(create(refs, [{ naturalWidth: 0, naturalHeight: 36 }]), /frame 1/);
});
