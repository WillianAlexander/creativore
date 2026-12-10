import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { test } from 'node:test';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { JobStore } from '../src/agent/jobs/store.js';
import { canonicalSha256 } from '../src/agent/store/canonical.js';
import { acquireLease, readLease } from '../src/agent/exec/lease.js';
import { inspectProcess } from '../src/agent/exec/procinfo.js';
import { currentIdentity } from '../src/agent/store/identity.js';
import { validateDocument } from '../src/contracts/registry.js';
import { locateBlender } from '../src/agent/blender/locate.js';
import { diagnoseBlender } from '../src/agent/blender/diagnose.js';
import { detectHardware } from '../src/agent/hardware/detect.js';
import { buildCapabilities, saveCapabilities } from '../src/agent/capabilities.js';
import { Executor } from '../src/agent/exec/executor.js';
import { validatePng } from '../src/agent/exec/png.js';
import { recordFrame, writeAttempt } from '../src/agent/exec/attempt.js';
import { publish } from '../src/agent/exec/publish.js';
import { TEMPLATE_REGISTRY } from '../src/agent/templates.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const config = loadAgentConfig({ repoRoot: root });
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8'));
const fake = path.join(import.meta.dirname, 'helpers/fake-blender.js');
const harness = path.join(import.meta.dirname, 'helpers/agent-executor-harness.js');
const fingerprint = 'a'.repeat(64);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const blender = locateBlender(config, { repoRoot: root, env: process.env, platform: process.platform });
const blenderSkip = blender && fs.existsSync(blender.path) ? false : `Blender unavailable (${blender?.path ?? 'no path'})`;

test('recover reports running without an execution lease as integrity failure and preserves bytes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-'));
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const store = new JobStore({ home, lockWaitMs: 100 });
    const doc = { ...manifest, id: 'recover-missing-lease' };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const dir = path.join(home, 'jobs', doc.id);
    const statePath = path.join(dir, 'state.json');
    const before = fs.readFileSync(statePath);
    const state = JSON.parse(before.toString());
    state.state = 'running';
    fs.writeFileSync(statePath, JSON.stringify(state));
    const corrupt = fs.readFileSync(statePath);
    const actions = await coordinator.recover({ dryRun: false });
    assert.ok(actions.some(item => item.code === 'INTEGRITY_FAILED'));
    assert.deepEqual(fs.readFileSync(statePath), corrupt);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('dead executor lease recovers running to interrupted and removes its lease', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-dead-'));
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const store = new JobStore({ home, lockWaitMs: 100 });
    const doc = { ...manifest, id: 'recover-dead-executor' };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const dir = path.join(home, 'jobs', doc.id);
    let lease = acquireLease(dir, { jobId: doc.id, attempt: 1, startRevision: 3, executionId: 'dead-execution' });
    const state = (await store.read(doc.id)).state!;
    const execution = { leaseId: lease.leaseId, executionId: lease.executionId, attempt: 1, startedAt: lease.createdAt, artifactsSha256: null };
    await store.transition(doc.id, 'running', { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
    lease = { ...lease, executor: { ...lease.executor, pid: 2147483000, processStart: null, instanceId: 'dead-executor' } };
    fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`);
    const actions = await coordinator.recover({ dryRun: false });
    assert.ok(actions.some(item => item.code === 'RECOVER_RUNNING'));
    assert.equal((await store.read(doc.id)).state?.state, 'interrupted');
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).op, 'recovered');
    assert.equal(events.at(-1).to, 'interrupted');
    assert.equal(fs.existsSync(path.join(dir, 'artifacts/result')), false);
    assert.equal(canonicalSha256(doc), (await store.read(doc.id)).state?.manifestSha256);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('PID reuse is not killed and unknown child identity is report-only', { timeout: 60000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-child-classification-'));
  let helper: ReturnType<typeof spawn> | undefined;
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const store = new JobStore({ home, lockWaitMs: 100 });
    const id = 'recover-child-classification';
    const doc = { ...manifest, id };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const dir = path.join(home, 'jobs', id);
    let lease = acquireLease(dir, { jobId: id, attempt: 1, startRevision: 3, executionId: 'child-execution' });
    let state = (await store.read(id)).state!;
    await store.transition(id, 'running', { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { leaseId: lease.leaseId, executionId: lease.executionId, attempt: 1, startedAt: lease.createdAt, artifactsSha256: null } });
    helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    assert.ok(helper.pid);
    let info = await inspectProcess(helper.pid!);
    for (let i = 0; i < 100 && !info.processStart; i += 1) { await sleep(20); info = await inspectProcess(helper.pid!); }
    assert.ok(info.processStart);
    lease = { ...lease, executor: { ...lease.executor, pid: 2147483000, instanceId: 'dead-for-reuse' }, child: { pid: helper.pid!, processStart: `reused-${info.processStart}`, hostname: currentIdentity().hostname, marker: '--reel-execution child-execution', startedAt: new Date().toISOString() } };
    fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`);
    let actions = await coordinator.recover({ dryRun: false });
    assert.equal((await store.read(id)).state?.state, 'interrupted');
    assert.equal((await inspectProcess(helper.pid!)).status, 'exists', 'a live process reusing the PID must not be killed');
    assert.ok(actions.some(action => action.code === 'RECOVER_RUNNING'));

    const unknownId = 'recover-unknown-child';
    await coordinator.submit(JSON.stringify({ ...manifest, id: unknownId }), { source: 'local-cli', requestId: null });
    const unknownDir = path.join(home, 'jobs', unknownId);
    let unknownLease = acquireLease(unknownDir, { jobId: unknownId, attempt: 1, startRevision: 3, executionId: 'unknown-execution' });
    state = (await store.read(unknownId)).state!;
    await store.transition(unknownId, 'running', { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { leaseId: unknownLease.leaseId, executionId: unknownLease.executionId, attempt: 1, startedAt: unknownLease.createdAt, artifactsSha256: null } });
    unknownLease = { ...unknownLease, executor: { ...unknownLease.executor, pid: 2147483000, instanceId: 'dead-for-unknown' }, child: { pid: helper.pid!, processStart: info.processStart, hostname: currentIdentity().hostname, marker: '--missing-marker', startedAt: new Date().toISOString() } };
    fs.writeFileSync(path.join(unknownDir, 'execution.lease'), `${JSON.stringify(unknownLease, null, 2)}\n`);
    const before = fs.readFileSync(path.join(unknownDir, 'state.json'));
    actions = await coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.jobId === unknownId && action.code === 'CHILD_UNKNOWN'));
    assert.deepEqual(fs.readFileSync(path.join(unknownDir, 'state.json')), before);
    assert.equal(fs.existsSync(path.join(unknownDir, 'execution.lease')), true);
    assert.equal((await inspectProcess(helper.pid!)).status, 'exists');
  } finally {
    helper?.kill('SIGKILL');
    if (helper?.exitCode === null) await Promise.race([new Promise(resolve => helper!.once('exit', resolve)), sleep(2000)]);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a live executor and child are left untouched by recover', { timeout: 60000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-live-'));
  let executorProcess: ChildProcess | undefined;
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const id = 'recover-live-executor';
    await coordinator.submit(JSON.stringify({ ...manifest, id }), { source: 'local-cli', requestId: null });
    const caps = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/capabilities.json'), 'utf8'));
    caps.fingerprint = fingerprint; caps.blender = { status: 'ok', path: 'fake-blender', version: '4.5.17', hash: 'b'.repeat(64), python: null, requires: config.blender.requires };
    caps.backends.cycles.CPU = { status: 'verified', devices: ['CPU'], ms: 1, error: null }; caps.verdict.usable = true;
    fs.writeFileSync(path.join(home, 'capabilities.json'), JSON.stringify(caps));
    executorProcess = spawn(process.execPath, [harness, root, home, id, fake], { env: { ...process.env, FAKE_BLENDER_MODE: 'slow' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const ids = await new Promise<{ child: number }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`harness startup timed out: ${output}`)), 15000);
      executorProcess!.stdout!.on('data', data => { output += data.toString(); const m = /running (\d+) (\d+)/.exec(output); if (m) { clearTimeout(timer); resolve({ child: Number(m[2]) }); } });
      executorProcess!.stderr!.on('data', data => { output += data.toString(); });
    });
    const dir = path.join(home, 'jobs', id);
    const before = fs.readFileSync(path.join(dir, 'state.json'));
    const actions = await coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.jobId === id && action.code === 'EXECUTOR_LIVE'));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
    assert.equal((await inspectProcess(ids.child)).status, 'exists');
  } finally {
    if (executorProcess && executorProcess.exitCode === null) {
      executorProcess.kill('SIGKILL');
      await Promise.race([new Promise(resolve => executorProcess!.once('exit', resolve)), sleep(5000)]);
      await new Coordinator({ repoRoot: root, home, config }).recover({ dryRun: false });
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('forced harness death reports fake Blender orphan outcome, then recovery kills verified child', { timeout: 60000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-orphan-'));
  let harnessProcess: ChildProcess | undefined;
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const id = 'recover-forced-harness';
    const doc = { ...manifest, id };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const capabilities = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/capabilities.json'), 'utf8'));
    capabilities.fingerprint = fingerprint;
    capabilities.blender = { status: 'ok', path: 'fake-blender', version: '4.5.17', hash: 'b'.repeat(64), python: null, requires: config.blender.requires };
    capabilities.backends.cycles.CPU = { status: 'verified', devices: ['CPU'], ms: 1, error: null };
    capabilities.verdict.usable = true;
    assert.equal(validateDocument(capabilities, 'agentcapabilities', 'caps').ok, true);
    fs.writeFileSync(path.join(home, 'capabilities.json'), JSON.stringify(capabilities));
    harnessProcess = spawn(process.execPath, [harness, root, home, id, fake], { env: { ...process.env, FAKE_BLENDER_MODE: 'slow' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const started = new Promise<{ executorPid: number; blenderPid: number }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`harness did not start Blender: ${output}`)), 15000);
      harnessProcess!.stdout!.on('data', chunk => {
        output += chunk.toString();
        const match = /running (\d+) (\d+)/.exec(output);
        if (match) { clearTimeout(timeout); resolve({ executorPid: Number(match[1]), blenderPid: Number(match[2]) }); }
      });
      harnessProcess!.stderr!.on('data', chunk => { output += chunk.toString(); });
    });
    const pids = await started;
    const progressFile = path.join(home, 'jobs', id, 'work/attempt-1/progress.json');
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(progressFile) && Date.now() < deadline) await sleep(20);
    assert.ok(fs.existsSync(progressFile), 'fake Blender rendered at least one frame before executor termination');
    assert.equal(pids.executorPid, harnessProcess.pid);
    harnessProcess.kill('SIGKILL');
    await Promise.race([new Promise<void>(resolve => harnessProcess!.once('exit', () => resolve())), sleep(5000)]);
    const childBefore = await inspectProcess(pids.blenderPid);
    const survived = childBefore.status === 'exists';
    process.stdout.write(`FAKE_ORPHAN platform=${process.platform} survivedExecutor=${survived} blenderPid=${pids.blenderPid}\n`);
    if (process.platform === 'linux') assert.equal(survived, true);
    const actions = await coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.code === 'ORPHAN_CHILD' || action.code === 'RECOVER_RUNNING'));
    const state = JSON.parse(fs.readFileSync(path.join(home, 'jobs', id, 'state.json'), 'utf8'));
    assert.equal(state.state, 'interrupted');
    assert.equal(fs.existsSync(path.join(home, 'jobs', id, 'execution.lease')), false);
    assert.equal(fs.existsSync(path.join(home, 'jobs', id, 'artifacts/result')), false);
    const events = fs.readFileSync(path.join(home, 'jobs', id, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.some(event => event.op === 'recovered' && event.to === 'interrupted'));
    assert.equal((await inspectProcess(pids.blenderPid)).status, 'gone');
  } finally {
    if (harnessProcess && harnessProcess.exitCode === null) harnessProcess.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('real Blender orphan is recovered, resumed, and verified', { timeout: 900000, skip: blenderSkip }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-real-'));
  const id = 'real-recover-resume';
  let harnessProcess: ChildProcess | undefined;
  const startedAt = Date.now();
  try {
    const diagnosis = await diagnoseBlender(config, { repoRoot: root, env: process.env, platform: process.platform, verify: true, workDir: home });
    const hardware = await detectHardware({ homeForDisk: home });
    saveCapabilities(home, buildCapabilities(hardware, diagnosis.blender, diagnosis.backends.cycles, diagnosis.backends.eevee));
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const doc = structuredClone(manifest) as Record<string, any>;
    doc.id = id; doc.profile.width = 64; doc.profile.height = 36; doc.profile.frames = { start: 1, end: 24 };
    doc.ext.blender.samples = 64; doc.ext.blender.denoise = false; doc.limits.timeoutSec = 600;
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    harnessProcess = spawn(process.execPath, [harness, root, home, id, '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const pids = await new Promise<{ executorPid: number; blenderPid: number }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`real Blender harness timeout: ${output}`)), 180000);
      harnessProcess!.stdout!.on('data', chunk => {
        output += chunk.toString();
        const match = /running (\d+) (\d+)/.exec(output);
        if (match) { clearTimeout(timeout); resolve({ executorPid: Number(match[1]), blenderPid: Number(match[2]) }); }
      });
      harnessProcess!.stderr!.on('data', chunk => { output += chunk.toString(); });
    });
    const progressFile = path.join(home, 'jobs', id, 'work/attempt-1/progress.json');
    const deadline = Date.now() + 180000;
    while (!fs.existsSync(progressFile) && Date.now() < deadline) await sleep(100);
    assert.ok(fs.existsSync(progressFile), 'real Blender must complete a frame before forced termination');
    harnessProcess.kill('SIGKILL');
    await Promise.race([new Promise<void>(resolve => harnessProcess!.once('exit', () => resolve())), sleep(10000)]);
    const survived = (await inspectProcess(pids.blenderPid)).status === 'exists';
    process.stdout.write(`REAL_ORPHAN platform=${process.platform} survivedExecutor=${survived} blenderPid=${pids.blenderPid}\n`);
    const coordinatorActions = await coordinator.recover({ dryRun: false });
    assert.ok(coordinatorActions.some(action => action.code === 'ORPHAN_CHILD' || action.code === 'RECOVER_RUNNING'));
    assert.equal((await new JobStore({ home, lockWaitMs: 100 }).read(id)).state?.state, 'interrupted');
    assert.equal((await inspectProcess(pids.blenderPid)).status, 'gone');
    const plan = await coordinator.resume(id) as { plan: { reusableFrames: number[] } };
    const resumed = await new Executor({ repoRoot: root, home, config }).runOnce({ jobId: id });
    assert.equal(resumed.outcome, 'succeeded', resumed.reason);
    const dir = path.join(home, 'jobs', id);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
    const artifacts = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8'));
    assert.equal(state.state, 'succeeded');
    assert.equal(artifacts.frames.length, 24);
    for (const frame of artifacts.frames) assert.equal(validatePng(path.join(dir, 'artifacts/result', frame.file), { width: 64, height: 36 }).ok, true);
    const attempt = JSON.parse(fs.readFileSync(path.join(dir, 'logs/attempt-2.json'), 'utf8'));
    process.stdout.write(`REAL_RESUME platform=${process.platform} elapsedMs=${Date.now() - startedAt} reusablePlan=${plan.plan.reusableFrames.length} reused=${attempt.reusedFrames.length} rendered=${attempt.renderedFrames.length}\n`);
  } finally {
    if (harnessProcess && harnessProcess.exitCode === null) harnessProcess.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recover never promotes a published result to succeeded', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-published-'));
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const store = new JobStore({ home, lockWaitMs: 100 });
    const id = 'recover-published-running';
    const doc = { ...manifest, id };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const dir = path.join(home, 'jobs', id);
    let lease = acquireLease(dir, { jobId: id, attempt: 1, startRevision: 3, executionId: 'published-execution' });
    const state = (await store.read(id)).state!;
    const execution = { leaseId: lease.leaseId, executionId: lease.executionId, attempt: 1, startedAt: lease.createdAt, artifactsSha256: null };
    await store.transition(id, 'running', { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
    const work = path.join(dir, 'work/attempt-1'); fs.mkdirSync(path.join(work, 'frames'), { recursive: true });
    const identity = { manifestSha256: canonicalSha256(doc), template: { id: (doc as any).scene.template, version: (doc as any).scene.version, sha256: TEMPLATE_REGISTRY['reference-orbit'].sha256 }, blender: { version: '4.5.17', hash: 'b'.repeat(64) }, backend: 'CPU', profile: (doc as any).profile, ext: (doc as any).ext };
    const attempt: Record<string, any> = { contract: 'reel.agentattempt/v1', jobId: id, attempt: 1, executionId: lease.executionId, leaseId: lease.leaseId, identity, startedAt: lease.createdAt, endedAt: null, outcome: 'running', exitCode: null, error: null, reusedFrames: [], renderedFrames: [] };
    const runConfig = path.join(work, 'fake-config.json');
    fs.writeFileSync(runConfig, JSON.stringify({ profile: (doc as any).profile, frames: [1, 2], outDir: path.join(work, 'frames'), executionId: lease.executionId }));
    const fakeRun = spawnSync(process.execPath, [fake, '--config', runConfig], { env: { ...process.env, FAKE_BLENDER_MODE: 'ok' }, timeout: 15000 });
    assert.equal(fakeRun.status, 0, fakeRun.stderr.toString()); fs.unlinkSync(runConfig);
    for (const n of [1, 2]) { const valid = validatePng(path.join(work, 'frames', `frame_${String(n).padStart(4, '0')}.png`), (doc as any).profile); assert.equal(valid.ok, true); recordFrame(work, n, { sha256: valid.sha256, bytes: valid.bytes }); }
    attempt.renderedFrames = [1, 2]; writeAttempt(work, attempt);
    publish({ jobDir: dir, attemptDir: work, attempt: attempt as any, identity, executionId: lease.executionId, profile: (doc as any).profile, frames: [1, 2] });
    lease = { ...lease, executor: { ...lease.executor, pid: 2147483000, instanceId: 'dead-published-executor' } };
    fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`);
    const actions = await coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.jobId === id && action.code === 'RECOVER_RUNNING'));
    assert.equal((await store.read(id)).state?.state, 'interrupted');
    assert.equal(fs.existsSync(path.join(dir, 'artifacts/result/artifacts.json')), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'artifacts/result/artifacts.json'), 'utf8')).executionId, lease.executionId);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('recover releases dead terminal leases and completes cancelling executions', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-windows-'));
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const store = new JobStore({ home, lockWaitMs: 100 });
    for (const [id, final] of [['recover-terminal-lease', 'failed'], ['recover-cancelling', 'cancelling']] as const) {
      await coordinator.submit(JSON.stringify({ ...manifest, id }), { source: 'local-cli', requestId: null });
      const dir = path.join(home, 'jobs', id);
      let lease = acquireLease(dir, { jobId: id, attempt: 1, startRevision: 3, executionId: `${id}-execution` });
      let state = (await store.read(id)).state!;
      const execution = { leaseId: lease.leaseId, executionId: lease.executionId, attempt: 1, startedAt: lease.createdAt, artifactsSha256: null };
      state = await store.transition(id, 'running', { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
      if (final === 'failed') await store.transition(id, 'failed', { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: 'simulated terminal crash', requestId: null });
      else await coordinator.cancel(id);
      lease = { ...lease, executor: { ...lease.executor, pid: 2147483000, instanceId: `dead-${id}` } };
      fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`);
      const actions = await coordinator.recover({ dryRun: false });
      const after = (await store.read(id)).state!;
      if (final === 'failed') {
        assert.equal(after.state, 'failed');
        assert.ok(actions.some(action => action.jobId === id && action.code === 'RELEASE_TERMINAL_LEASE'));
      } else {
        assert.equal(after.state, 'cancelled');
        assert.ok(actions.some(action => action.jobId === id && action.code === 'RECOVER_CANCELLING'));
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').at(-1)!).op, 'recovered');
      }
      assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('recover dry-run leaves lease and state unchanged', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-dry-'));
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const doc = { ...manifest, id: 'recover-dry-run' };
    await coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: null });
    const dir = path.join(home, 'jobs', doc.id);
    let lease = acquireLease(dir, { jobId: doc.id, attempt: 1, startRevision: 3, executionId: 'dry-run-execution' });
    lease = { ...lease, executor: { ...lease.executor, pid: 2147483000, instanceId: 'dead-dry-run' } };
    fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`);
    const stateBefore = fs.readFileSync(path.join(dir, 'state.json'));
    const leaseBefore = fs.readFileSync(path.join(dir, 'execution.lease'));
    const actions = await coordinator.recover({ dryRun: true });
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), stateBefore);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'execution.lease')), leaseBefore);
    assert.equal(actions.some(action => action.code === 'RELEASE_READY_LEASE'), true);
    const applied = await coordinator.recover({ dryRun: false });
    assert.ok(applied.some(action => action.code === 'RELEASE_READY_LEASE'));
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).state, 'ready');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('dry-run does not kill a verified-live orphan child', { timeout: 30000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover73-dry-child-'));
  let helper: ChildProcess | undefined;
  try {
    const coordinator = new Coordinator({ repoRoot: root, home, config });
    const store = new JobStore({ home, lockWaitMs: 100 });
    const id = 'recover-dry-live-child';
    await coordinator.submit(JSON.stringify({ ...manifest, id }), { source: 'local-cli', requestId: null });
    const dir = path.join(home, 'jobs', id);
    let lease = acquireLease(dir, { jobId: id, attempt: 1, startRevision: 3, executionId: 'dry-child-execution' });
    const ready = (await store.read(id)).state!;
    await store.transition(id, 'running', { expectedRevision: ready.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { leaseId: lease.leaseId, executionId: lease.executionId, attempt: 1, startedAt: lease.createdAt, artifactsSha256: null } });
    const marker = '--reel-execution dry-child-marker';
    helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--reel-execution', 'dry-child-marker'], { stdio: 'ignore' });
    assert.ok(helper.pid);
    let info = await inspectProcess(helper.pid);
    for (let i = 0; i < 5 && !info.processStart; i += 1) { await sleep(100); info = await inspectProcess(helper.pid!); }
    assert.equal(info.status, 'exists', `helper process should be live: ${JSON.stringify(info)}`);
    assert.ok(info.processStart, `helper process start time unavailable: ${JSON.stringify(info)}`); assert.ok(info.commandLine?.includes(marker), `helper command line missing marker: ${info.commandLine}`);
    lease = { ...lease, executor: { ...lease.executor, pid: 2147483000, instanceId: 'dead-dry-child-owner' }, child: { pid: helper.pid, processStart: info.processStart, hostname: currentIdentity().hostname, marker, startedAt: new Date().toISOString() } };
    fs.writeFileSync(path.join(dir, 'execution.lease'), `${JSON.stringify(lease, null, 2)}\n`);
    const stateBefore = fs.readFileSync(path.join(dir, 'state.json'));
    const leaseBefore = fs.readFileSync(path.join(dir, 'execution.lease'));
    const actions = await coordinator.recover({ dryRun: true });
    assert.ok(actions.some(action => action.jobId === id && action.code === 'ORPHAN_CHILD'));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), stateBefore);
    assert.deepEqual(fs.readFileSync(path.join(dir, 'execution.lease')), leaseBefore);
    assert.equal((await inspectProcess(helper.pid)).status, 'exists');
  } finally {
    helper?.kill('SIGKILL');
    if (helper?.exitCode === null) await Promise.race([new Promise(resolve => helper!.once('exit', resolve)), sleep(2000)]);
    fs.rmSync(home, { recursive: true, force: true });
  }
});
