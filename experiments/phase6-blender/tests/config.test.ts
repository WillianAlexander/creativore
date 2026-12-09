import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadExperimentConfig } from '../src/config.js';

test('reference config is valid and preserves profile/extension separation', () => {
  const cfg = loadExperimentConfig(path.resolve('experiments/phase6-blender/configs/reference.json'));
  assert.ok(cfg.config);
  assert.equal(cfg.config.profile.width, 1280);
  assert.equal(cfg.config.profile.height, 720);
  assert.equal(cfg.config.profile.fps, 24);
  assert.deepEqual(cfg.config.profile.frames, { start: 1, end: 120 });
  assert.equal(cfg.config.ext.blender.engine, 'cycles');
  assert.equal(cfg.config.ext.blender.samples, 64);
});

test('each invalid profile and Blender setting reports its field', () => {
  const base = JSON.parse(fs.readFileSync('experiments/phase6-blender/configs/reference.json', 'utf8')) as Record<string, any>;
  const cases: Array<[string, (x: any) => void]> = [
    ['profile.width', x => { x.profile.width = 0; }],
    ['profile.height', x => { x.profile.height = 719; }],
    ['profile.fps', x => { x.profile.fps = 23; }],
    ['profile.frames.start', x => { x.profile.frames.start = 121; }],
    ['ext.blender.engine', x => { x.ext.blender.engine = 'unknown'; }],
    ['ext.blender.samples', x => { x.ext.blender.samples = 0; }],
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase6-config-'));
  try {
    for (const [field, mutate] of cases) {
      const data = structuredClone(base);
      mutate(data);
      const file = path.join(dir, 'case.json');
      fs.writeFileSync(file, JSON.stringify(data));
      const result = loadExperimentConfig(file);
      assert.ok(result.issues.some(issue => issue.includes(field)), `${field}: ${result.issues.join('; ')}`);
      assert.equal(result.config, null);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
