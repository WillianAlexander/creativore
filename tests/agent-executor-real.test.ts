import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadAgentConfig } from '../src/agent/config.js';
import { locateBlender } from '../src/agent/blender/locate.js';
import { diagnoseBlender } from '../src/agent/blender/diagnose.js';
import { detectHardware } from '../src/agent/hardware/detect.js';
import { buildCapabilities, saveCapabilities } from '../src/agent/capabilities.js';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { Executor } from '../src/agent/exec/executor.js';
import { readLease } from '../src/agent/exec/lease.js';
import { inspectProcess } from '../src/agent/exec/procinfo.js';
import { validatePng } from '../src/agent/exec/png.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const config = loadAgentConfig({ repoRoot: root });
const blender = locateBlender(config, { repoRoot: root, env: process.env, platform: process.platform });
const skipped = blender && fs.existsSync(blender.path) ? false : `Blender 4.5.17 not found at the configured/default location (${blender?.path ?? 'no path'})`;

async function setup(home: string, id: string, frames: number, samples: number): Promise<Coordinator> {
  const diagnosis = await diagnoseBlender(config, { repoRoot: root, env: process.env, platform: process.platform, verify: true, workDir: home });
  const hardware = await detectHardware({ homeForDisk: home });
  const caps = buildCapabilities(hardware, diagnosis.blender, diagnosis.backends.cycles, diagnosis.backends.eevee);
  saveCapabilities(home, caps);
  const coordinator = new Coordinator({ repoRoot: root, home, config });
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8'));
  doc.id = id;
  doc.profile.width = 64;
  doc.profile.height = 36;
  doc.profile.frames = { start: 1, end: frames };
  doc.ext.blender.samples = samples;
  doc.ext.blender.denoise = false;
  doc.limits.timeoutSec = 600;
  await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
  return coordinator;
}

async function waitForChild(home: string, id: string, timeoutMs: number): Promise<{ pid: number; processStart: string | null }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lease = readLease(path.join(home, 'jobs', id));
    if (lease && lease !== 'invalid' && lease.child) return lease.child;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Blender child was not recorded within ${timeoutMs}ms`);
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('real Blender renders verified 64x36 CPU frames', { skip: skipped, timeout: 600000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-executor-real-'));
  const id = 'real-render-t6';
  const started = Date.now();
  try {
    await setup(home, id, 3, 1);
    const execution = new Executor({ repoRoot: root, home, config });
    const run = execution.runOnce({ jobId: id });
    const child = await waitForChild(home, id, 180000);
    const result = await run;
    const elapsedMs = Date.now() - started;
    assert.equal(result.outcome, 'succeeded', result.reason);
    const dir = path.join(home, 'jobs', id);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const artifacts = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8'));
    assert.equal(state.state, 'succeeded');
    assert.equal(artifacts.frames.length, 3);
    for (const frame of artifacts.frames) {
      const file = path.join(dir, 'artifacts/result', frame.file);
      assert.equal(validatePng(file, { width: 64, height: 36 }).ok, true);
      assert.equal(sha256(file), frame.sha256);
    }
    assert.match(fs.readFileSync(path.join(dir, 'logs/blender-1.log'), 'utf8'), /REEL_READY .*4\.5\.17/);
    assert.equal((await inspectProcess(child.pid)).status, 'gone');
    process.stdout.write(`REAL_RENDER platform=${process.platform} elapsedMs=${elapsedMs} blenderPid=${child.pid} gone=true\n`);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('real Blender cancellation stops the recorded child and writes state before releasing lease', { skip: skipped, timeout: 900000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-executor-cancel-real-'));
  const id = 'real-cancel-t6';
  const started = Date.now();
  let orderingObserved = false;
  try {
    const coordinator = await setup(home, id, 24, 64);
    const execution = new Executor({
      repoRoot: root,
      home,
      config,
      faults: {
        afterTerminalWrite: () => {
          const state = JSON.parse(fs.readFileSync(path.join(home, 'jobs', id, 'state.json'), 'utf8'));
          orderingObserved = state.state === 'cancelled' && fs.existsSync(path.join(home, 'jobs', id, 'execution.lease'));
        },
      },
    });
    const run = execution.runOnce({ jobId: id });
    const child = await waitForChild(home, id, 180000);
    const beforeCancel = Date.now();
    const cancelling = await coordinator.cancel(id);
    assert.equal(cancelling.state, 'cancelling');
    const result = await run;
    const elapsedMs = Date.now() - started;
    assert.equal(result.outcome, 'cancelled', result.reason);
    assert.equal(orderingObserved, true, 'terminal state must be durable while the lease still exists');
    const dir = path.join(home, 'jobs', id);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(state.state, 'cancelled');
    assert.equal(fs.existsSync(path.join(dir, 'artifacts/result')), false);
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    assert.equal((await inspectProcess(child.pid)).status, 'gone');
    process.stdout.write(`REAL_CANCEL platform=${process.platform} elapsedMs=${elapsedMs} cancelToTerminalMs=${Date.now() - beforeCancel} blenderPid=${child.pid} gone=true\n`);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
