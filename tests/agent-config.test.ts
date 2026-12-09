import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadAgentConfig } from '../src/agent/config.js';
import { defaultHome, resolveHome } from '../src/agent/paths.js';
import { AgentError } from '../src/agent/errors.js';

const root = path.resolve(import.meta.dirname, '..', '..');
test('loads committed agent defaults and layers local and environment overrides', () => {
  const cfg = loadAgentConfig({ repoRoot: root, env: {}, platform: process.platform });
  assert.equal(cfg.blender.requires, '>=4.5.0 <4.6.0'); assert.equal(cfg.limits.maxFrames, 2400);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config-'));
  try {
    fs.copyFileSync(path.join(root, 'agent.config.json'), path.join(dir, 'agent.config.json'));
    fs.writeFileSync(path.join(dir, 'agent.local.json'), JSON.stringify({ [process.platform]: { limits: { maxFrames: 100 }, home: 'local-home' } }));
    const local = loadAgentConfig({ repoRoot: dir, env: {}, platform: process.platform }); assert.equal(local.limits.maxFrames, 100); assert.equal(local.home, 'local-home');
    const env = loadAgentConfig({ repoRoot: dir, env: { REEL_AGENT_HOME: 'env-home', REEL_AGENT_BLENDER: 'blender-bin' }, platform: process.platform });
    assert.equal(env.home, 'env-home'); assert.equal(env.blender.path, 'blender-bin');
    fs.writeFileSync(path.join(dir, 'agent.local.json'), JSON.stringify({ limits: { maxFrames: 'bad' } }));
    assert.throws(() => loadAgentConfig({ repoRoot: dir, env: {}, platform: process.platform }), (e: unknown) => e instanceof AgentError && e.code === 'CONFIG_INVALID' && e.message.includes('limits'));
    fs.unlinkSync(path.join(dir, 'agent.config.json'));
    assert.throws(() => loadAgentConfig({ repoRoot: dir, env: {}, platform: process.platform }), (e: unknown) => e instanceof AgentError && e.code === 'CONFIG_NOT_FOUND');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('home resolution follows platform defaults, relative overrides and precedence', () => {
  assert.equal(defaultHome('win32', { LOCALAPPDATA: 'C:\\Users\\x\\Local' }, 'C:\\Users\\x'), 'C:\\Users\\x\\Local\\ReelEngine\\Agent');
  assert.equal(defaultHome('win32', {}, 'C:\\Users\\x'), 'C:\\Users\\x\\AppData\\Local\\ReelEngine\\Agent');
  assert.equal(defaultHome('linux', { XDG_DATA_HOME: '/data' }, '/home/x'), '/data/reel-engine/agent');
  assert.equal(defaultHome('linux', {}, '/home/x'), '/home/x/.local/share/reel-engine/agent');
  assert.equal(resolveHome({ home: 'relative' } as any, {}, '/repo'), path.resolve('/repo', 'relative'));
  assert.equal(resolveHome({ home: 'local' } as any, { REEL_AGENT_HOME: 'env' }, '/repo'), path.resolve('/repo', 'env'));
});
