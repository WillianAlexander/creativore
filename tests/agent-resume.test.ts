import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { Executor } from '../src/agent/exec/executor.js';
import { JobStore } from '../src/agent/jobs/store.js';
import { resumeJob } from '../src/agent/exec/resume.js';
import { spawnSync } from 'node:child_process';
import { recordFrame, writeAttempt } from '../src/agent/exec/attempt.js';
import { publish } from '../src/agent/exec/publish.js';
import { validatePng } from '../src/agent/exec/png.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const config = loadAgentConfig({ repoRoot: root });
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8'));
const fake = path.join(import.meta.dirname, 'helpers/fake-blender.js');
const fingerprint = 'a'.repeat(64);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function hash(file: string): string { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function writeCapabilities(home: string, fp = fingerprint, version = '4.5.17', blenderHash = 'b'.repeat(64)): void {
  const caps = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/capabilities.json'), 'utf8'));
  caps.fingerprint = fp;
  caps.blender = { status: 'ok', path: 'fake-blender', version, hash: blenderHash, python: null, requires: config.blender.requires };
  caps.backends.cycles.CPU = { status: 'verified', devices: ['CPU'], ms: 1, error: null };
  caps.verdict.usable = true;
  fs.writeFileSync(path.join(home, 'capabilities.json'), JSON.stringify(caps));
}
async function createInterrupted(id: string, fps = fingerprint) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-resume-integration-'));
  const coordinator = new Coordinator({ repoRoot: root, home, config });
  const doc = structuredClone(manifest) as Record<string, any>;
  doc.id = id; doc.profile.width = 64; doc.profile.height = 36; doc.profile.frames = { start: 1, end: 2 };
  await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
  writeCapabilities(home, fps);
  const abort = new AbortController();
  const oldMode = process.env.FAKE_BLENDER_MODE; const oldDelay = process.env.FAKE_BLENDER_DELAY_MS;
  // deterministic interruption: the fake Blender renders frame 1 and then hangs, so frame 2 can never exist when we stop
  process.env.FAKE_BLENDER_MODE = 'hang-after-frame-1'; process.env.FAKE_BLENDER_DELAY_MS = '0';
  const run = new Executor({ repoRoot: root, home, config, blender: { command: process.execPath, argsPrefix: [fake] }, faults: { currentFingerprint: fps } }).runOnce({ jobId: id, signal: abort.signal });
  const records = path.join(home, 'jobs', id, 'work/attempt-1/frames.jsonl');
  const deadline = Date.now() + 60000;
  while ((!fs.existsSync(records) || !fs.readFileSync(records, 'utf8').includes('"n":1')) && Date.now() < deadline) await sleep(20);
  assert.ok(fs.existsSync(records) && fs.readFileSync(records, 'utf8').includes('"n":1'), 'frame 1 is validated and recorded before the stop');
  abort.abort();
  const result = await run;
  if (oldMode === undefined) delete process.env.FAKE_BLENDER_MODE; else process.env.FAKE_BLENDER_MODE = oldMode;
  if (oldDelay === undefined) delete process.env.FAKE_BLENDER_DELAY_MS; else process.env.FAKE_BLENDER_DELAY_MS = oldDelay;
  assert.equal(result.outcome, 'interrupted');
  return { home, id, coordinator, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}
async function waitForRunFile(ctx: { home: string; id: string }, attempt: number): Promise<string> {
  const dir = path.join(ctx.home, 'jobs', ctx.id, 'work', `attempt-${attempt}`);
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (fs.existsSync(dir)) {
      const name = fs.readdirSync(dir).find(item => item.startsWith('run-'));
      if (name) return path.join(dir, name);
    }
    await sleep(20);
  }
  throw new Error(`attempt-${attempt} run file was not written`);
}
function preparePublication(ctx: { home: string; id: string }, staged: boolean): void {
  const dir = path.join(ctx.home, 'jobs', ctx.id);
  const work = path.join(dir, 'work/attempt-1');
  const attemptFile = path.join(dir, 'logs/attempt-1.json');
  const attempt = JSON.parse(fs.readFileSync(attemptFile, 'utf8'));
  const outDir = path.join(work, 'frames');
  const configFile = path.join(work, 'resume-test-config.json');
  fs.writeFileSync(configFile, JSON.stringify({ profile: attempt.identity.profile, frames: [2], outDir, executionId: attempt.executionId }));
  const result = spawnSync(process.execPath, [fake, '--config', configFile], { env: { ...process.env, FAKE_BLENDER_MODE: 'ok' }, timeout: 15000 });
  assert.equal(result.status, 0, result.stderr.toString());
  fs.unlinkSync(configFile);
  const frame = validatePng(path.join(outDir, 'frame_0002.png'), attempt.identity.profile);
  assert.equal(frame.ok, true);
  recordFrame(work, 2, { sha256: frame.sha256, bytes: frame.bytes });
  attempt.renderedFrames = [1, 2];
  attempt.outcome = 'succeeded';
  writeAttempt(work, attempt);
  fs.writeFileSync(attemptFile, `${JSON.stringify(attempt, null, 2)}\n`);
  publish({ jobDir: dir, attemptDir: work, attempt, identity: attempt.identity, executionId: attempt.executionId, profile: attempt.identity.profile, frames: [1, 2] });
  if (staged) fs.renameSync(path.join(dir, 'artifacts/result'), path.join(dir, 'artifacts', `.publish-${attempt.executionId}`));
}
function runFake(ctx: { home: string; id: string }, fp = fingerprint) {
  const oldMode = process.env.FAKE_BLENDER_MODE; const oldDelay = process.env.FAKE_BLENDER_DELAY_MS;
  process.env.FAKE_BLENDER_MODE = 'slow'; process.env.FAKE_BLENDER_DELAY_MS = '300';
  const keepConfig = { ...config, executor: { ...config.executor, keepWorkOnSuccess: true } };
  const run = new Executor({ repoRoot: root, home: ctx.home, config: keepConfig, blender: { command: process.execPath, argsPrefix: [fake] }, faults: { currentFingerprint: fp } }).runOnce({ jobId: ctx.id });
  return { run, restore: () => { if (oldMode === undefined) delete process.env.FAKE_BLENDER_MODE; else process.env.FAKE_BLENDER_MODE = oldMode; if (oldDelay === undefined) delete process.env.FAKE_BLENDER_DELAY_MS; else process.env.FAKE_BLENDER_DELAY_MS = oldDelay; } };
}

test('resume rejects any state other than interrupted without changing state files', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-resume-'));
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const doc = { ...manifest, id: 'resume-not-interrupted' };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const stateFile = path.join(home, 'jobs', doc.id, 'state.json');
    const before = fs.readFileSync(stateFile);
    await assert.rejects(coordinator.resume(doc.id), { code: 'NOT_RESUMABLE' });
    assert.deepEqual(fs.readFileSync(stateFile), before);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('compatible resume copies verified frames and renders only missing frames', { timeout: 60000 }, async () => {
  const ctx = await createInterrupted('resume-compatible');
  try {
    const oldFrame = path.join(ctx.home, 'jobs', ctx.id, 'work/attempt-1/frames/frame_0001.png');
    const oldBytes = fs.readFileSync(oldFrame);
    const plan = await resumeJob({ repoRoot: root, home: ctx.home, config, currentFingerprint: fingerprint }, ctx.id) as { plan: { compatible: boolean; reusableFrames: number[] } };
    assert.equal(plan.plan.compatible, true);
    assert.deepEqual(plan.plan.reusableFrames, [1]);
    const running = runFake(ctx);
    try {
      const runFile = await waitForRunFile(ctx, 2);
      const runFrames = JSON.parse(fs.readFileSync(runFile, 'utf8')).frames;
      const copiedFrameBytes = fs.readFileSync(path.join(ctx.home, 'jobs', ctx.id, 'work/attempt-2/frames/frame_0001.png'));
      assert.equal((await running.run).outcome, 'succeeded');
      const dir = path.join(ctx.home, 'jobs', ctx.id);
      const attempt = JSON.parse(fs.readFileSync(path.join(dir, 'logs/attempt-2.json'), 'utf8'));
      assert.deepEqual(runFrames, [2]);
      assert.deepEqual(attempt.reusedFrames, [1]);
      assert.deepEqual(attempt.renderedFrames, [2]);
      assert.deepEqual(copiedFrameBytes, oldBytes);
      const artifacts = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8'));
      for (const frame of artifacts.frames) assert.equal(hash(path.join(dir, 'artifacts/result', frame.file)), frame.sha256);
    } finally { running.restore(); }
  } finally { ctx.close(); }
});

test('a frame tampered after resume is rejected and re-rendered rather than mixed', { timeout: 60000 }, async () => {
  const ctx = await createInterrupted('resume-tampered');
  try {
    const plan = await resumeJob({ repoRoot: root, home: ctx.home, config, currentFingerprint: fingerprint }, ctx.id) as { plan: { reusableFrames: number[] } };
    assert.deepEqual(plan.plan.reusableFrames, [1]);
    const oldFrame = path.join(ctx.home, 'jobs', ctx.id, 'work/attempt-1/frames/frame_0001.png');
    const bytes = fs.readFileSync(oldFrame); bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff; fs.writeFileSync(oldFrame, bytes);
    const running = runFake(ctx);
    try {
      const runFile = await waitForRunFile(ctx, 2);
      const runFrames = JSON.parse(fs.readFileSync(runFile, 'utf8')).frames;
      assert.equal((await running.run).outcome, 'succeeded');
      const dir = path.join(ctx.home, 'jobs', ctx.id);
      const attempt = JSON.parse(fs.readFileSync(path.join(dir, 'logs/attempt-2.json'), 'utf8'));
      assert.deepEqual(runFrames, [1, 2]);
      assert.deepEqual(attempt.reusedFrames, []);
      assert.deepEqual(attempt.renderedFrames, [1, 2]);
      const published = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8'));
      assert.equal(published.frames.length, 2);
      for (const frame of published.frames) assert.equal(hash(path.join(dir, 'artifacts/result', frame.file)), frame.sha256);
    } finally { running.restore(); }
  } finally { ctx.close(); }
});

test('staged and published same-execution publications finalize without spawning Blender', { timeout: 60000 }, async () => {
  for (const staged of [true, false]) {
    const ctx = await createInterrupted(staged ? 'resume-staged-publication' : 'resume-published-publication');
    try {
      preparePublication(ctx, staged);
      const plan = await resumeJob({ repoRoot: root, home: ctx.home, config, currentFingerprint: fingerprint }, ctx.id) as { plan: { publication: string } };
      assert.equal(plan.plan.publication, staged ? 'staged' : 'published');
      const result = await new Executor({ repoRoot: root, home: ctx.home, config, blender: { command: process.execPath, argsPrefix: [fake] }, faults: { currentFingerprint: fingerprint } }).runOnce({ jobId: ctx.id });
      assert.equal(result.outcome, 'succeeded', result.reason);
      const dir = path.join(ctx.home, 'jobs', ctx.id);
      assert.equal(fs.existsSync(path.join(dir, 'logs/blender-2.log')), false, 'publication recovery must not invoke Blender');
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      const artifacts = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8'));
      assert.equal(state.state, 'succeeded');
      assert.equal(artifacts.executionId, state.execution.executionId);
      assert.equal(artifacts.frames.length, 2);
      for (const frame of artifacts.frames) assert.equal(hash(path.join(dir, 'artifacts/result', frame.file)), frame.sha256);
    } finally { ctx.close(); }
  }
});

test('incompatible resume starts fresh without reusing prior frames', { timeout: 60000 }, async () => {
  const ctx = await createInterrupted('resume-incompatible');
  const different = 'c'.repeat(64);
  try {
    writeCapabilities(ctx.home, different, '4.5.18', 'd'.repeat(64));
    const plan = await resumeJob({ repoRoot: root, home: ctx.home, config, currentFingerprint: different }, ctx.id) as { plan: { compatible: boolean; reusableFrames: number[] } };
    assert.equal(plan.plan.compatible, false);
    assert.deepEqual(plan.plan.reusableFrames, []);
    const running = runFake(ctx, different);
    try {
      const runFile = await waitForRunFile(ctx, 2);
      const runFrames = JSON.parse(fs.readFileSync(runFile, 'utf8')).frames;
      assert.equal((await running.run).outcome, 'succeeded');
      const dir = path.join(ctx.home, 'jobs', ctx.id);
      const attempt = JSON.parse(fs.readFileSync(path.join(dir, 'logs/attempt-2.json'), 'utf8'));
      assert.deepEqual(attempt.reusedFrames, []);
      assert.deepEqual(attempt.renderedFrames, [1, 2]);
      assert.deepEqual(runFrames, [1, 2]);
    } finally { running.restore(); }
  } finally { ctx.close(); }
});
