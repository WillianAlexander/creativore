import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config/config.js';
import { EngineError } from '../src/shared/errors.js';

const REPO_CONFIG = path.resolve(import.meta.dirname, '..', '..', 'engine.config.json');

function tmpConfig(over: (j: Record<string, any>) => void, local?: Record<string, unknown>): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-config-'));
  const j = JSON.parse(fs.readFileSync(REPO_CONFIG, 'utf8'));
  over(j);
  fs.writeFileSync(path.join(d, 'engine.config.json'), JSON.stringify(j));
  if (local) fs.writeFileSync(path.join(d, 'engine.local.json'), JSON.stringify(local));
  return path.join(d, 'engine.config.json');
}

test('loads the committed engine.config.json with absolute paths', () => {
  const cfg = loadConfig(REPO_CONFIG, {});
  assert.equal(cfg.voice.defaultProvider, 'kokoro');
  assert.equal(cfg.voice.fallbackProvider, 'edge');
  assert.equal(cfg.render.preferCanvas2d, true);
  assert.equal(cfg.lemo.path, path.resolve(path.dirname(REPO_CONFIG), '../lemo-opuscar'));
  assert.ok(path.isAbsolute(cfg.paths.build));
});

test('engine.local.json and REEL_* env override the defaults, in that order', () => {
  const f = tmpConfig(() => {}, { tools: { ffmpeg: 'C:/ffmpeg/bin/ffmpeg.exe' }, lemo: { path: '/opt/lemo' } });
  try {
    const cfg = loadConfig(f, { REEL_LIB: '/srv/lemo' });
    assert.equal(cfg.tools.ffmpeg, 'C:/ffmpeg/bin/ffmpeg.exe');
    // paths resolve against the config file's folder (on Windows a drive-less absolute path takes that folder's drive)
    assert.equal(cfg.lemo.path, path.resolve(path.dirname(f), '/srv/lemo'));
    assert.equal(cfg.sources.length, 3);
    assert.equal(cfg.sources[2], 'env:REEL_LIB');
  } finally {
    fs.rmSync(path.dirname(f), { recursive: true, force: true });
  }
});

test('rejects invalid values with CONFIG_INVALID', () => {
  const bad = [
    (j: Record<string, any>) => { j.render.workers = 0; },
    (j: Record<string, any>) => { j.voice.defaultProvider = 'openai'; },
    (j: Record<string, any>) => { delete j.tools.ffmpeg; },
  ];
  for (const mutate of bad) {
    const f = tmpConfig(mutate);
    try {
      assert.throws(() => loadConfig(f, {}), (e: unknown) => e instanceof EngineError && e.code === 'CONFIG_INVALID');
    } finally {
      fs.rmSync(path.dirname(f), { recursive: true, force: true });
    }
  }
});
