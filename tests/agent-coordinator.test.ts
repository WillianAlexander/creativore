import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { test } from 'node:test';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { JobStore } from '../src/agent/jobs/store.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { AgentError } from '../src/agent/errors.js';
import { canonicalSha256 } from '../src/agent/store/canonical.js';
import { validateDocument } from '../src/contracts/registry.js';
import { validateJob } from '../src/agent/jobs/validate.js';
import { acquireLease } from '../src/agent/exec/lease.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const fixture = fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8');
const manifest = JSON.parse(fixture) as Record<string, any>;
const config = loadAgentConfig({ repoRoot: root });
function setup(validate?: ConstructorParameters<typeof Coordinator>[0]['validate']) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-coordinator-'));
  const coordinator = new Coordinator({ repoRoot: root, home, config, validate });
  return { home, coordinator, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const submit = (coordinator: Coordinator, doc: unknown = manifest) => coordinator.submit(JSON.stringify(doc), { source: 'local-cli', requestId: 'request-1' });

test('valid submit creates queued, validating, ready events with claim cleared', async () => {
  const ctx = setup();
  try {
    const result = await submit(ctx.coordinator);
    assert.equal(result.outcome, 'created');
    assert.equal(result.job.state, 'ready');
    assert.equal(result.job.claim, null);
    const lines = fs.readFileSync(path.join(ctx.home, 'jobs', 'orbit-test', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lines.map(event => event.to), ['queued', 'validating', 'ready']);
    assert.deepEqual(lines.map(event => event.op), ['received', 'transition', 'transition']);
    assert.equal((await ctx.coordinator.status() as any).contract, 'reel.agentcoordinator/v1');
    assert.equal(validateDocument(await ctx.coordinator.status(), 'agentcoordinator', 'status').ok, true);
  } finally { ctx.close(); }
});

test('structural rejection leaves no job folder; formatting is idempotent and changed manifest conflicts', async () => {
  const ctx = setup();
  try {
    for (const bad of [fixture.replace('"id":"orbit-test"', '"id":"orbit-test","extra":1'), fixture.replace('"format":"png"', '"format":"mp4"'), fixture.replace('"id":"orbit-test"', '"id":"orbit-test","id":"other"'), ' '.repeat(config.coordinator!.maxManifestBytes + 1)]) {
      await assert.rejects(ctx.coordinator.submit(bad, { source: 'local-cli', requestId: null }));
      assert.equal(fs.existsSync(path.join(ctx.home, 'jobs')), false);
    }
    const first = await submit(ctx.coordinator);
    const reordered = JSON.stringify({ output: manifest.output, limits: manifest.limits, ext: manifest.ext, profile: manifest.profile, scene: manifest.scene, kind: manifest.kind, id: manifest.id, contract: manifest.contract });
    const second = await ctx.coordinator.submit(reordered, { source: 'local-cli', requestId: 'request-1' });
    assert.equal(first.outcome, 'created');
    assert.equal(second.outcome, 'existing');
    assert.equal(second.job.revision, 3);
    const changed = structuredClone(manifest); changed.profile.width += 2;
    await assert.rejects(submit(ctx.coordinator, changed), { code: 'JOB_ID_CONFLICT' });
    assert.equal(fs.readFileSync(path.join(ctx.home, 'jobs/orbit-test/events.jsonl'), 'utf8').trim().split('\n').length, 3);
  } finally { ctx.close(); }
});

test('environment validation failure persists failed with issues', async () => {
  const ctx = setup();
  try {
    const invalidEnvironment = structuredClone(manifest);
    invalidEnvironment.ext.blender.engine = 'eevee';
    const result = await submit(ctx.coordinator, invalidEnvironment);
    assert.equal(result.job.state, 'failed');
    assert.equal(result.issues?.[0]?.code, 'JOB_ENGINE_NOT_ALLOWED');
    assert.equal(result.job.error?.code, 'JOB_INVALID');
  } finally { ctx.close(); }
});

test('cancel queued, ready, validating and failed; cancelled is a no-op and failed is terminal', async () => {
  const ctx = setup(async () => ({ ok: true, issues: [] }));
  try {
    const queued = { ...manifest, id: 'orbit-queued' };
    const queuedStore = new JobStore({ home: ctx.home, lockWaitMs: 100 });
    await queuedStore.create(queued, canonicalSha256(queued), { source: 'local-cli', requestId: null });
    assert.equal((await ctx.coordinator.cancel('orbit-queued')).state, 'cancelled');
    await ctx.coordinator.submit(JSON.stringify(manifest), { source: 'local-cli', requestId: null });
    const cancelled = await ctx.coordinator.cancel('orbit-test');
    assert.equal(cancelled.state, 'cancelled');
    assert.equal((await ctx.coordinator.cancel('orbit-test')).revision, cancelled.revision);
    const second = { ...manifest, id: 'orbit-second' };
    await ctx.coordinator.submit(JSON.stringify(second), { source: 'local-cli', requestId: null });
    assert.equal((await ctx.coordinator.cancel('orbit-second')).state, 'cancelled');
    const failedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-coordinator-fail-'));
    try {
      const failed = new Coordinator({ repoRoot: root, home: failedHome, config, validate: () => ({ ok: false, issues: [] }) });
      await failed.submit(JSON.stringify({ ...manifest, id: 'orbit-failed' }), { source: 'local-cli', requestId: null });
      await assert.rejects(failed.cancel('orbit-failed'), { code: 'JOB_TERMINAL' });
    } finally { fs.rmSync(failedHome, { recursive: true, force: true }); }
  } finally { ctx.close(); }
});

test('cancellation during blocked validation is acknowledged without a late ready event', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ctx = setup(async () => { entered(); await blocked; return { ok: true, issues: [] }; });
  try {
    const pending = submit(ctx.coordinator);
    await started;
    assert.equal((await ctx.coordinator.cancel('orbit-test')).state, 'cancelling');
    release();
    assert.equal((await pending).job.state, 'cancelled');
    const events = fs.readFileSync(path.join(ctx.home, 'jobs/orbit-test/events.jsonl'), 'utf8');
    assert.match(events, /"to":"cancelling"/);
    assert.match(events, /"to":"cancelled"/);
    assert.doesNotMatch(events, /"to":"ready"/);
  } finally { ctx.close(); }
});

test('queue status tracks freshness and status counts all states', async () => {
  const ctx = setup();
  try {
    await submit(ctx.coordinator);
    const status = await ctx.coordinator.status() as any;
    assert.equal(status.counts.ready, 1);
    assert.equal(status.queue.status, 'fresh');
    fs.writeFileSync(path.join(ctx.home, 'coordinator/queue.json'), '{}');
    assert.equal((await ctx.coordinator.status() as any).queue.status, 'invalid');
  } finally { ctx.close(); }
});

test('late validation in separate processes is cancelled before validator completion', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-coordinator-late-'));
  const manifestFile = path.join(home, 'manifest.json');
  fs.writeFileSync(manifestFile, fixture);
  const helper = path.join(import.meta.dirname, 'helpers/agent-coordinator-harness.js');
  const submitter = spawn(process.execPath, [helper, 'submit', home, manifestFile, '--slow-validation-ms', '15000'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  submitter.stdout!.on('data', chunk => { output += chunk.toString(); });
  submitter.stderr!.on('data', chunk => { errors += chunk.toString(); });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`submit did not enter validation: ${output} ${errors}`)), 10000);
      submitter.stdout!.on('data', () => { if (output.includes('validating')) { clearTimeout(timer); resolve(); } });
      submitter.once('exit', code => { clearTimeout(timer); reject(new Error(`submit exited early ${code}: ${errors}`)); });
    });
    const canceller = spawn(process.execPath, [helper, 'cancel', home, 'orbit-test'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const cancelOutput = await new Promise<string>((resolve, reject) => {
      let text = '';
      let stderr = '';
      const timer = setTimeout(() => { canceller.kill('SIGKILL'); reject(new Error('cancel harness timed out')); }, 10000);
      canceller.stdout!.on('data', chunk => { text += chunk.toString(); });
      canceller.stderr!.on('data', chunk => { stderr += chunk.toString(); });
      canceller.once('exit', code => { clearTimeout(timer); code === 0 ? resolve(text) : reject(new Error(`cancel exit ${code}: ${stderr}`)); });
    });
    assert.match(cancelOutput, /"state":"cancelling"/);
    const result = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => { submitter.kill('SIGKILL'); reject(new Error('submit harness timed out')); }, 30000);
      submitter.once('exit', code => { clearTimeout(timer); resolve(code); });
    });
    assert.equal(result, 0, errors);
    const state = JSON.parse(fs.readFileSync(path.join(home, 'jobs/orbit-test/state.json'), 'utf8'));
    assert.equal(state.state, 'cancelled');
    const events = fs.readFileSync(path.join(home, 'jobs/orbit-test/events.jsonl'), 'utf8');
    assert.match(events, /"to":"validating"/);
    assert.match(events, /"to":"cancelling"/);
    assert.match(events, /"to":"cancelled"/);
  } finally {
    if (submitter.exitCode === null) submitter.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('environment validator is the 7.1 validator and canonical manifest hashing ignores key order', () => {
  const first = canonicalSha256(manifest);
  const reversed = Object.fromEntries(Object.entries(manifest).reverse());
  assert.equal(canonicalSha256(reversed), first);
  assert.equal(validateJob(manifest, config, root, 'fixture').ok, true);
});

test('cancel running preserves execution and lease bytes while transitioning to cancelling', async () => {
  const ctx = setup();
  try {
    await submit(ctx.coordinator);
    const store = new JobStore({ home: ctx.home, lockWaitMs: 100 });
    const ready = (await store.read('orbit-test')).state!;
    const lease = acquireLease(path.join(ctx.home, 'jobs/orbit-test'), { jobId: 'orbit-test', attempt: 1, startRevision: ready.revision, executionId: 'execution-running' });
    const running = await store.transition('orbit-test', 'running', { expectedRevision: ready.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { leaseId: lease.leaseId, executionId: lease.executionId, attempt: 1, startedAt: new Date().toISOString(), artifactsSha256: null } });
    const leasePath = path.join(ctx.home, 'jobs/orbit-test/execution.lease');
    const beforeLease = fs.readFileSync(leasePath);
    const cancelling = await ctx.coordinator.cancel('orbit-test');
    assert.equal(cancelling.state, 'cancelling');
    assert.equal(cancelling.revision, running.revision + 1);
    assert.deepEqual(cancelling.execution, running.execution);
    assert.deepEqual(fs.readFileSync(leasePath), beforeLease);
    const events = fs.readFileSync(path.join(ctx.home, 'jobs/orbit-test/events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).from, 'running');
    assert.equal(events.at(-1).to, 'cancelling');
    assert.equal(events.at(-1).actor.source, 'local-cli');
  } finally { ctx.close(); }
});

test('cancel interrupted transitions to cancelled and preserves execution history', async () => {
  const ctx = setup();
  try {
    await submit(ctx.coordinator);
    const store = new JobStore({ home: ctx.home, lockWaitMs: 100 });
    const ready = (await store.read('orbit-test')).state!;
    const execution = { leaseId: 'lease-interrupted', executionId: 'execution-interrupted', attempt: 1, startedAt: new Date().toISOString(), artifactsSha256: null };
    const running = await store.transition('orbit-test', 'running', { expectedRevision: ready.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
    const interrupted = await store.transition('orbit-test', 'interrupted', { expectedRevision: running.revision, actor: 'executor', source: 'local-cli', reason: 'test interruption', requestId: null });
    const cancelled = await ctx.coordinator.cancel('orbit-test');
    assert.equal(cancelled.state, 'cancelled');
    assert.deepEqual(cancelled.execution, interrupted.execution);
    assert.equal(fs.existsSync(path.join(ctx.home, 'jobs/orbit-test/execution.lease')), false);
    const events = fs.readFileSync(path.join(ctx.home, 'jobs/orbit-test/events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.slice(-2).map(event => [event.from, event.to]), [['running', 'interrupted'], ['interrupted', 'cancelled']]);
    assert.equal(events.at(-1).actor.source, 'local-cli');
  } finally { ctx.close(); }
});

test('late validation and concurrent real process submits serialize', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-coordinator-process-'));
  const manifestFile = path.join(home, 'manifest.json');
  fs.writeFileSync(manifestFile, fixture);
  const helper = path.join(import.meta.dirname, 'helpers/agent-coordinator-harness.js');
  const spawnHarness = (args: string[]): ChildProcess => spawn(process.execPath, [helper, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const outputs: string[] = [];
  const children: ChildProcess[] = [];
  try {
    const jobs = Array.from({ length: 4 }, () => spawnHarness(['submit', home, manifestFile]));
    children.push(...jobs);
    const results = jobs.map(child => new Promise<string>((resolve, reject) => {
      let output = '';
      child.stdout!.on('data', chunk => { output += chunk.toString(); });
      const timer = setTimeout(() => reject(new Error(`submit harness timed out: ${output}`)), 20000);
      child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error(`harness exit ${code}: ${output}`)); });
    }));
    outputs.push(...await Promise.all(results));
    const summaries = outputs.map(output => JSON.parse(output.trim().split('\n').at(-1)!));
    assert.equal(summaries.filter(result => result.outcome === 'created').length, 1);
    assert.equal(summaries.filter(result => result.outcome === 'existing').length, 3);
    assert.deepEqual(fs.readdirSync(path.join(home, 'jobs')).filter(name => name === 'orbit-test'), ['orbit-test']);
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});
