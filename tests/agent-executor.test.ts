import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { test } from 'node:test';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { Executor } from '../src/agent/exec/executor.js';
import { acquireLease, readLease } from '../src/agent/exec/lease.js';
import { inspectProcess } from '../src/agent/exec/procinfo.js';
import { JobStore } from '../src/agent/jobs/store.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { currentIdentity } from '../src/agent/store/identity.js';
import { validateDocument } from '../src/contracts/registry.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const config = loadAgentConfig({ repoRoot: root });
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8'));
const fingerprint = 'a'.repeat(64);
const fake = path.join(import.meta.dirname, 'helpers/fake-blender.js');
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function capabilities(): Record<string, any> {
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/capabilities.json'), 'utf8'));
  doc.fingerprint = fingerprint;
  doc.blender = { status: 'ok', path: 'fake-blender', version: '4.5.17', hash: 'b'.repeat(64), python: null, requires: config.blender.requires };
  doc.backends.cycles.CPU = { status: 'verified', devices: ['CPU'], ms: 1, error: null };
  doc.verdict.usable = true;
  return doc;
}

async function setup(options: { id?: string; config?: typeof config; edit?: (doc: Record<string, any>) => void } = {}): Promise<{ home: string; id: string; coordinator: Coordinator; close: () => void }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-executor-'));
  const id = options.id ?? 'orbit-test';
  const coordinator = new Coordinator({ repoRoot: root, home, config: options.config ?? config });
  const doc = structuredClone(manifest) as Record<string, any>;
  doc.id = id;
  doc.profile.width = 64;
  doc.profile.height = 36;
  doc.profile.frames = { start: 1, end: 2 };
  options.edit?.(doc);
  await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
  const caps = capabilities();
  assert.equal(validateDocument(caps, 'agentcapabilities', 'caps').ok, true);
  fs.writeFileSync(path.join(home, 'capabilities.json'), JSON.stringify(caps));
  return { home, id, coordinator, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}

type ExecutorOverrides = Partial<ConstructorParameters<typeof Executor>[0]>;
function executor(ctx: { home: string }, options: ExecutorOverrides = {}): Executor {
  return new Executor({ repoRoot: root, home: ctx.home, config, blender: { command: process.execPath, argsPrefix: [fake] }, faults: { currentFingerprint: fingerprint }, ...options });
}

function hash(file: string): string { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function jobDir(ctx: { home: string; id: string }): string { return path.join(ctx.home, 'jobs', ctx.id); }

async function waitForLeaseChild(ctx: { home: string; id: string }, timeoutMs = 60000): Promise<{ pid: number; processStart: string | null }> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const lease = readLease(jobDir(ctx));
    if (lease && lease !== 'invalid' && lease.child) return lease.child;
    await sleep(20);
  }
  throw new Error(`execution child was not recorded within ${timeoutMs}ms`);
}

async function waitForProgress(ctx: { home: string; id: string }, timeoutMs = 60000): Promise<any> {
  const file = path.join(jobDir(ctx), 'work/attempt-1/progress.json');
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* the file is being replaced atomically (Windows can briefly refuse the read); try again */
    }
    await sleep(20);
  }
  throw new Error(`progress was not written within ${timeoutMs}ms; ${describeJob(ctx)}`);
}

/** What the job looked like when a wait gave up: state, lease, work files and the end of the Blender log. */
function describeJob(ctx: { home: string; id: string }): string {
  const dir = jobDir(ctx);
  const read = (file: string): string => { try { return fs.readFileSync(path.join(dir, file), 'utf8'); } catch { return '<missing>'; } };
  const list = (sub: string): string => { try { return fs.readdirSync(path.join(dir, sub), { recursive: true }).join(','); } catch { return '<missing>'; } };
  let state = '<unreadable>';
  try { state = JSON.parse(read('state.json')).state; } catch { /* reported as unreadable */ }
  return `state=${state} lease=${fs.existsSync(path.join(dir, 'execution.lease'))} work=[${list('work')}] logs=[${list('logs')}] log1=${JSON.stringify(read('logs/blender-1.log').slice(-400))}`;
}

function runMode(ctx: { home: string; id: string }, mode: string, options: ExecutorOverrides = {}, signal?: AbortSignal) {
  const previousMode = process.env.FAKE_BLENDER_MODE;
  const previousDelay = process.env.FAKE_BLENDER_DELAY_MS;
  process.env.FAKE_BLENDER_MODE = mode;
  process.env.FAKE_BLENDER_DELAY_MS = '100';
  const run = executor(ctx, options).runOnce({ jobId: ctx.id, signal });
  return {
    run,
    restore: () => {
      if (previousMode === undefined) delete process.env.FAKE_BLENDER_MODE;
      else process.env.FAKE_BLENDER_MODE = previousMode;
      if (previousDelay === undefined) delete process.env.FAKE_BLENDER_DELAY_MS;
      else process.env.FAKE_BLENDER_DELAY_MS = previousDelay;
    },
  };
}

async function assertChildGone(child: { pid: number }): Promise<void> {
  const info = await inspectProcess(child.pid);
  assert.equal(info.status, 'gone', `child ${child.pid} should be gone, got ${info.status}`);
}

async function assertFailed(ctx: { home: string; id: string }, code: string): Promise<void> {
  const dir = jobDir(ctx);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.state, 'failed');
  assert.equal(state.error.code, code);
  assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
  assert.equal(fs.existsSync(path.join(dir, 'artifacts/result')), false);
}

test('backend refusal leaves ready state, revision, lease, and attempts unchanged', async () => {
  const ctx = await setup({ edit: doc => { doc.ext.blender.device = 'verified-gpu'; } });
  try {
    const result = await executor(ctx).runOnce({ jobId: ctx.id });
    assert.equal(result.outcome, 'not-runnable');
    const state = JSON.parse(fs.readFileSync(path.join(jobDir(ctx), 'state.json'), 'utf8'));
    assert.equal(state.state, 'ready');
    assert.equal(state.revision, 3);
    assert.equal(fs.existsSync(path.join(jobDir(ctx), 'execution.lease')), false);
    assert.deepEqual(fs.readdirSync(path.join(jobDir(ctx), 'work')), []);
  } finally { ctx.close(); }
});

test('backend missing, stale, Eevee, and modified-template refusal leaves the job ready', async () => {
  const scenarios: Array<{ name: string; setupOptions?: Parameters<typeof setup>[0]; executorOptions?: ExecutorOverrides; prepare?: (ctx: Awaited<ReturnType<typeof setup>>) => void }> = [
    { name: 'missing capabilities', prepare: ctx => fs.unlinkSync(path.join(ctx.home, 'capabilities.json')) },
    { name: 'stale capabilities', executorOptions: { faults: { currentFingerprint: 'c'.repeat(64) } } },
    { name: 'Eevee', setupOptions: { config: { ...config, allowedEngines: ['cycles', 'eevee'] }, edit: doc => { doc.ext.blender.engine = 'eevee'; } } },
  ];
  for (const scenario of scenarios) {
    const ctx = await setup(scenario.setupOptions);
    try {
      scenario.prepare?.(ctx);
      const result = await executor(ctx, scenario.executorOptions).runOnce({ jobId: ctx.id });
      assert.equal(result.outcome, 'not-runnable', scenario.name);
      const state = JSON.parse(fs.readFileSync(path.join(jobDir(ctx), 'state.json'), 'utf8'));
      assert.equal(state.state, 'ready');
      assert.equal(state.revision, 3);
      assert.equal(fs.existsSync(path.join(jobDir(ctx), 'execution.lease')), false);
      assert.deepEqual(fs.readdirSync(path.join(jobDir(ctx), 'work')), []);
    } finally { ctx.close(); }
  }
  const ctx = await setup();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-template-modified-'));
  try {
    const script = path.join(scratch, 'experiments/phase6-blender/blender/scene.py');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'modified pinned template');
    const result = await executor(ctx, { repoRoot: scratch }).runOnce({ jobId: ctx.id });
    assert.equal(result.outcome, 'not-runnable');
    const state = JSON.parse(fs.readFileSync(path.join(jobDir(ctx), 'state.json'), 'utf8'));
    assert.equal(state.state, 'ready');
    assert.equal(state.revision, 3);
    assert.equal(fs.existsSync(path.join(jobDir(ctx), 'execution.lease')), false);
    assert.deepEqual(fs.readdirSync(path.join(jobDir(ctx), 'work')), []);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    ctx.close();
  }
});

test('fake Blender success publishes byte-verified frames and retains attempt history in logs', async () => {
  const ctx = await setup();
  try {
    const result = await executor(ctx).runOnce({ jobId: ctx.id });
    const dir = jobDir(ctx);
    assert.equal(result.outcome, 'succeeded', result.reason);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const artifacts = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8'));
    assert.equal(state.state, 'succeeded');
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    assert.equal(artifacts.frames.length, 2);
    for (const frame of artifacts.frames) assert.equal(hash(path.join(dir, 'artifacts/result', frame.file)), frame.sha256);
    assert.match(fs.readFileSync(path.join(dir, 'logs/blender-1.log'), 'utf8'), /REEL_FRAME 1/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'logs/attempt-1.json'), 'utf8')).outcome, 'succeeded');
    const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.slice(-2).map(event => [event.from, event.to]), [['ready', 'running'], ['running', 'succeeded']]);
    assert.equal(events.at(-2).execution.leaseId, state.execution.leaseId);
    assert.equal(events.at(-1).execution.artifactsSha256, state.execution.artifactsSha256);
    assert.equal(fs.existsSync(path.join(dir, 'work')), false);
  } finally { ctx.close(); }
});

test('live helper lease returns LEASE_HELD without changing state', async () => {
  const ctx = await setup();
  let helper: ChildProcess | undefined;
  try {
    helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    assert.ok(helper.pid);
    let processStart: string | null = null;
    for (let index = 0; index < 100 && !processStart; index += 1) {
      processStart = (await inspectProcess(helper.pid!)).processStart;
      if (!processStart) await sleep(20);
    }
    assert.ok(processStart);
    const dir = jobDir(ctx);
    const now = new Date().toISOString();
    const identity = { ...currentIdentity(), pid: helper.pid, processStart, at: now };
    const lease = { contract: 'reel.agentlease/v1', jobId: ctx.id, leaseId: crypto.randomUUID(), executionId: crypto.randomUUID(), attempt: 1, startRevision: 3, executor: identity, child: null, createdAt: now };
    assert.equal(validateDocument(lease, 'agentlease', 'lease').ok, true);
    fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`, { flag: 'wx' });
    const before = fs.readFileSync(path.join(dir, 'state.json'));
    await assert.rejects(executor(ctx).runOnce({ jobId: ctx.id }), { code: 'LEASE_HELD' });
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
    assert.equal(fs.existsSync(path.join(dir, 'work/attempt-1')), false);
  } finally {
    helper?.kill('SIGKILL');
    if (helper?.exitCode === null) await Promise.race([new Promise(resolve => helper!.once('exit', resolve)), sleep(2000)]);
    ctx.close();
  }
});

test('CAS race releases only its lease and preserves the racing transition', async () => {
  const ctx = await setup();
  try {
    const store = new JobStore({ home: ctx.home, lockWaitMs: 100 });
    const beforeEvents = fs.readFileSync(path.join(jobDir(ctx), 'events.jsonl'), 'utf8').trim().split('\n').length;
    const result = await executor(ctx, { faults: { currentFingerprint: fingerprint, afterRead: async () => {
      const ready = (await store.read(ctx.id)).state!;
      await store.transition(ctx.id, 'cancelled', { expectedRevision: ready.revision, actor: 'cancel', source: 'local-cli', reason: 'race', requestId: null });
    } } }).runOnce({ jobId: ctx.id });
    const dir = jobDir(ctx);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(result.outcome, 'not-runnable');
    assert.equal(state.state, 'cancelled');
    assert.equal(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').length, beforeEvents + 1);
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    assert.equal(fs.existsSync(path.join(dir, 'work/attempt-1')), false);
  } finally { ctx.close(); }
});

test('cancel during slow render kills child and writes cancelled state before lease removal', async () => {
  const ctx = await setup();
  let observedOrder = false;
  // the fake renders frame 1 and then hangs: the run is guaranteed to be alive when the test cancels it
  const running = runMode(ctx, 'hang-after-frame-1', { faults: { currentFingerprint: fingerprint, afterTerminalWrite: () => {
    const state = JSON.parse(fs.readFileSync(path.join(jobDir(ctx), 'state.json'), 'utf8'));
    observedOrder = state.state === 'cancelled' && fs.existsSync(path.join(jobDir(ctx), 'execution.lease'));
  } } });
  try {
    const child = await waitForLeaseChild(ctx);
    await waitForProgress(ctx);
    assert.equal((await ctx.coordinator.cancel(ctx.id)).state, 'cancelling');
    assert.equal((await running.run).outcome, 'cancelled');
    assert.equal(observedOrder, true);
    const dir = jobDir(ctx);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).state, 'cancelled');
    assert.equal(fs.existsSync(path.join(dir, 'artifacts/result')), false);
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('exit 3 fails with RENDER_FAILED and leaves no result', async () => {
  const ctx = await setup();
  const running = runMode(ctx, 'exit-3-after-frame-1');
  try {
    const child = await waitForLeaseChild(ctx);
    const result = await running.run;
    assert.equal(result.outcome, 'failed');
    await assertFailed(ctx, 'RENDER_FAILED');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('stall fails with RENDER_STALLED and terminates the fake process', async () => {
  const ctx = await setup({ config: { ...config, executor: { ...config.executor, pollMs: 25, stallSec: 1 } } });
  const running = runMode(ctx, 'hang-after-frame-1', { config: { ...config, executor: { ...config.executor, pollMs: 25, stallSec: 1 } }, faults: { currentFingerprint: fingerprint } });
  try {
    const child = await waitForLeaseChild(ctx);
    assert.equal((await running.run).outcome, 'failed');
    await assertFailed(ctx, 'RENDER_STALLED');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('SIGTERM-ignoring fake is force-killed after stall', async () => {
  const testConfig = { ...config, executor: { ...config.executor, pollMs: 25, stallSec: 1 } };
  const ctx = await setup({ config: testConfig });
  const running = runMode(ctx, 'ignore-sigterm', { config: testConfig, faults: { currentFingerprint: fingerprint } });
  try {
    const child = await waitForLeaseChild(ctx);
    assert.equal((await running.run).outcome, 'failed');
    await assertFailed(ctx, 'RENDER_STALLED');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('global timeout fails with RENDER_TIMEOUT and kills child', async () => {
  const testConfig = { ...config, executor: { ...config.executor, pollMs: 25, stallSec: 10 } };
  const ctx = await setup({ config: testConfig, edit: doc => { doc.limits.timeoutSec = 1; } });
  const running = runMode(ctx, 'hang-after-frame-1', { config: testConfig, faults: { currentFingerprint: fingerprint } });
  try {
    const child = await waitForLeaseChild(ctx);
    assert.equal((await running.run).outcome, 'failed');
    await assertFailed(ctx, 'RENDER_TIMEOUT');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('corrupt frame fails with FRAMES_INVALID and is not published', async () => {
  const ctx = await setup();
  const running = runMode(ctx, 'corrupt-frame-1');
  try {
    const child = await waitForLeaseChild(ctx);
    assert.equal((await running.run).outcome, 'failed');
    await assertFailed(ctx, 'FRAMES_INVALID');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('oversized frame fails with OUTPUT_LIMIT and is not published', async () => {
  const ctx = await setup({ edit: doc => { doc.limits.maxOutputMb = 1; } });
  const running = runMode(ctx, 'huge-frame');
  try {
    const child = await waitForLeaseChild(ctx);
    assert.equal((await running.run).outcome, 'failed');
    await assertFailed(ctx, 'OUTPUT_LIMIT');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('publication conflict preserves prior result byte-for-byte', async () => {
  const ctx = await setup();
  const resultDir = path.join(jobDir(ctx), 'artifacts/result');
  fs.mkdirSync(resultDir);
  fs.writeFileSync(path.join(resultDir, 'operator-data.bin'), Buffer.from([0, 1, 2, 255]));
  const prior = fs.readFileSync(path.join(resultDir, 'operator-data.bin'));
  const running = runMode(ctx, 'ok');
  try {
    const child = await waitForLeaseChild(ctx);
    assert.equal((await running.run).outcome, 'failed');
    const state = JSON.parse(fs.readFileSync(path.join(jobDir(ctx), 'state.json'), 'utf8'));
    assert.equal(state.state, 'failed');
    assert.equal(state.error.code, 'PUBLISH_CONFLICT');
    assert.equal(fs.existsSync(path.join(jobDir(ctx), 'execution.lease')), false);
    assert.deepEqual(fs.readFileSync(path.join(resultDir, 'operator-data.bin')), prior);
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('executor stop signal writes interrupted state and releases lease after child exits', async () => {
  const ctx = await setup();
  const controller = new AbortController();
  const running = runMode(ctx, 'hang-after-frame-1', { faults: { currentFingerprint: fingerprint } }, controller.signal);
  try {
    const child = await waitForLeaseChild(ctx);
    await waitForProgress(ctx);
    controller.abort();
    assert.equal((await running.run).outcome, 'interrupted');
    const dir = jobDir(ctx);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(state.state, 'interrupted');
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    assert.equal(fs.existsSync(path.join(dir, 'artifacts/result')), false);
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});

test('crash after terminal state write leaves terminal state and lease for recovery', async () => {
  const ctx = await setup();
  try {
    const execution = executor(ctx, { faults: { currentFingerprint: fingerprint, afterTerminalWrite: () => { throw new Error('simulated crash after terminal state'); } } });
    await assert.rejects(execution.runOnce({ jobId: ctx.id }), /simulated crash/);
    const dir = jobDir(ctx);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    assert.equal(state.state, 'succeeded');
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), true);
    assert.equal(fs.existsSync(path.join(dir, 'artifacts/result/artifacts.json')), true);
  } finally { ctx.close(); }
});

test('progress is valid and identifies the active attempt and lease while rendering', async () => {
  const ctx = await setup();
  const running = runMode(ctx, 'hang-after-frame-1');
  try {
    const child = await waitForLeaseChild(ctx);
    const progress = await waitForProgress(ctx);
    const lease = readLease(jobDir(ctx));
    assert.ok(lease && lease !== 'invalid');
    assert.equal(validateDocument(progress, 'agentprogress', 'progress').ok, true);
    assert.equal(progress.attempt, 1);
    assert.equal(progress.leaseId, lease.leaseId);
    assert.equal(progress.completedFrames, 1);
    assert.equal(progress.totalFrames, 2);
    assert.equal(progress.currentFrame, 1);
    // the success path is covered by its own test; here the hung render is ended by a cancel
    assert.equal((await ctx.coordinator.cancel(ctx.id)).state, 'cancelling');
    assert.equal((await running.run).outcome, 'cancelled');
    await assertChildGone(child);
  } finally { running.restore(); ctx.close(); }
});
