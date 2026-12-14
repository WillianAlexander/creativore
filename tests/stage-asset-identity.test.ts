// The stage identity must follow the bytes of the assets that reach the stage, not only their paths: frames
// regenerated at the same paths have to invalidate stage (and so render), while a changed music file must not.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stagedAssetHashes } from '../src/production/stages.js';

function project(t: { after(fn: () => void): void }): { dir: string; assets: { id: string; path: string }[]; resolved: { assets: { id: string; type: string; path: string }[] } } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-stage-assets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets', 'frame.png'), 'first picture');
  fs.writeFileSync(path.join(dir, 'assets', 'music.wav'), 'first music');
  return {
    dir,
    assets: [{ id: 'frame', path: 'assets/frame.png' }, { id: 'music', path: 'assets/music.wav' }],
    // what the resolver lists: only the assets the scenes reference, with stage-relative paths
    resolved: { assets: [{ id: 'frame', type: 'image', path: 'project/assets/frame.png' }] },
  };
}

test('new bytes at the same path change the identity of a staged asset', t => {
  const p = project(t);
  const before = stagedAssetHashes(p.dir, p.assets, p.resolved);
  fs.writeFileSync(path.join(p.dir, 'assets', 'frame.png'), 'second picture');
  const after = stagedAssetHashes(p.dir, p.assets, p.resolved);
  assert.equal(before.length, 1);
  assert.equal(before[0]![0], 'frame');
  assert.match(String(before[0]![1]), /^[0-9a-f]{64}$/);
  assert.notDeepEqual(after, before);
});

test('an asset that does not reach the stage leaves the identity alone', t => {
  const p = project(t);
  const before = stagedAssetHashes(p.dir, p.assets, p.resolved);
  fs.writeFileSync(path.join(p.dir, 'assets', 'music.wav'), 'second music');
  assert.deepEqual(stagedAssetHashes(p.dir, p.assets, p.resolved), before);
});

test('a staged asset whose file is missing is recorded as null, and no resolved project gives no entries', t => {
  const p = project(t);
  fs.rmSync(path.join(p.dir, 'assets', 'frame.png'));
  assert.deepEqual(stagedAssetHashes(p.dir, p.assets, p.resolved), [['frame', null]]);
  assert.deepEqual(stagedAssetHashes(p.dir, p.assets, null), []);
});
