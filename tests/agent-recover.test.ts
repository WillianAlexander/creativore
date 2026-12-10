import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { JobStore, type JobState } from '../src/agent/jobs/store.js';
import { buildEvent, lineHash, type JobEvent } from '../src/agent/jobs/events.js';
import { appendLine } from '../src/agent/store/atomic.js';
import type { JobClaim } from '../src/agent/jobs/events.js';
import { canonicalSha256 } from '../src/agent/store/canonical.js';
import { currentIdentity } from '../src/agent/store/identity.js';
import { acquireLock } from '../src/agent/store/lock.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8')) as Record<string, unknown>;
const config = loadAgentConfig({ repoRoot: root });
function context() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-recover-'));
  const coordinator = new Coordinator({ repoRoot: root, home, config });
  const store = new JobStore({ home, lockWaitMs: 100 });
  return { home, coordinator, store, close: () => fs.rmSync(home, { recursive: true, force: true }) };
}
async function create(ctx: ReturnType<typeof context>, id = 'orbit-test') {
  const doc = { ...manifest, id };
  await ctx.store.create(doc, canonicalSha256(doc), { source: 'local-cli', requestId: null });
  return path.join(ctx.home, 'jobs', id);
}
function snapshot(root: string): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else rows.push([path.relative(root, file), fs.readFileSync(file).toString('base64')]);
    }
  };
  if (fs.existsSync(root)) walk(root);
  return rows.sort(([a], [b]) => a.localeCompare(b));
}
function deadClaim(): JobClaim { return { kind: 'validation', instanceId: 'dead-instance', pid: 2147483000, hostname: currentIdentity().hostname, platform: process.platform, processStart: null, at: new Date().toISOString() }; }
async function validating(ctx: ReturnType<typeof context>, dir: string, claim: JobClaim = deadClaim()) {
  await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
  return dir;
}

test('dry-run proposes recovery without changing the tree; state-behind reconciles from its one valid event', async () => {
  const ctx = context();
  try {
    const dir = await create(ctx);
    const crashingStore = new JobStore({ home: ctx.home, lockWaitMs: 100, faults: { afterEventAppend: () => { throw new Error('crash'); } } });
    await assert.rejects(crashingStore.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim: deadClaim() }), /crash/);
    const stateFile = path.join(dir, 'state.json');
    const before = snapshot(ctx.home);
    const proposed = await ctx.coordinator.recover({ dryRun: true });
    assert.ok(proposed.some(action => action.code === 'STATE_BEHIND'));
    assert.deepEqual(snapshot(ctx.home), before);
    const actions = await ctx.coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.code === 'STATE_BEHIND'));
    assert.equal((await ctx.store.read('orbit-test')).state?.state, 'queued');
  } finally { ctx.close(); }
});

test('recover fixes missing newline and backs up/truncates only an incomplete final line', async () => {
  const ctx = context();
  try {
    const dir = await create(ctx);
    const events = path.join(dir, 'events.jsonl');
    fs.writeFileSync(events, fs.readFileSync(events, 'utf8').trimEnd());
    await ctx.coordinator.recover({ dryRun: false });
    assert.ok(fs.readFileSync(events, 'utf8').endsWith('\n'));
    fs.appendFileSync(events, '{"torn":');
    const beforeLines = fs.readFileSync(events, 'utf8').split('\n').length;
    const actions = await ctx.coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.code === 'TORN_EVENT_TAIL'));
    assert.ok(fs.readdirSync(dir).some(name => name.startsWith('events.jsonl.corrupt-')));
    assert.equal(fs.readFileSync(events, 'utf8').split('\n').length, beforeLines);
  } finally { ctx.close(); }
});

test('state ahead, broken middle chain and manifest tampering are report-only', async () => {
  for (const kind of ['ahead', 'chain', 'manifest', 'invalid-file'] as const) {
    const ctx = context();
    try {
      const dir = await create(ctx);
      const files = ['job.json', 'state.json', 'events.jsonl'].map(name => path.join(dir, name));
      if (kind === 'ahead') { const state = JSON.parse(fs.readFileSync(files[1]!, 'utf8')); state.revision = 2; fs.writeFileSync(files[1]!, JSON.stringify(state)); }
      if (kind === 'chain') { await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim: deadClaim() }); const rows = fs.readFileSync(files[2]!, 'utf8').trim().split('\n'); const event = JSON.parse(rows[1]!); event.prev = 'f'.repeat(64); rows[1] = JSON.stringify(event); fs.writeFileSync(files[2]!, `${rows.join('\n')}\n`); }
      if (kind === 'manifest') { const record = JSON.parse(fs.readFileSync(files[0]!, 'utf8')); record.manifest.output.format = 'mp4'; fs.writeFileSync(files[0]!, JSON.stringify(record)); }
      if (kind === 'invalid-file') fs.writeFileSync(files[1]!, '{');
      const before = files.map(file => fs.readFileSync(file));
      const actions = await ctx.coordinator.recover({ dryRun: false });
      assert.ok(actions.some(action => action.code === 'INTEGRITY_FAILED'));
      assert.deepEqual(files.map(file => fs.readFileSync(file)), before);
    } finally { ctx.close(); }
  }
});

test('dead validating/cancelling claims recover, while live, unknown, missing claims and 7.3 states remain untouched', async () => {
  const cases = ['dead-validating', 'dead-cancelling', 'live', 'unknown', 'missing', 'running', 'interrupted'] as const;
  for (const kind of cases) {
    const ctx = context();
    try {
      const dir = await create(ctx);
      let claim = deadClaim();
      if (kind === 'live') { const identity = currentIdentity(); claim = { ...identity, kind: 'validation' }; }
      if (kind === 'unknown') claim.hostname = 'another-host';
      if (kind.startsWith('dead')) await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
      if (kind === 'dead-cancelling') await ctx.coordinator.cancel('orbit-test');
      if (kind === 'live' || kind === 'unknown') await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
      if (kind === 'missing') { await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim: deadClaim() }); const stateFile = path.join(dir, 'state.json'); const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); state.claim = null; fs.writeFileSync(stateFile, JSON.stringify(state)); }
      if (kind === 'running' || kind === 'interrupted') { const stateFile = path.join(dir, 'state.json'); const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as JobState; const event: JobEvent = { contract: 'reel.agentjobevent/v1', seq: 2, at: new Date().toISOString(), op: 'transition', from: 'queued', to: kind === 'running' ? 'running' : 'interrupted', revision: 2, actor: { instanceId: 'test-instance', pid: process.pid, source: 'local-cli' }, requestId: null, reason: null, prev: state.lastEventHash, claim: null, error: null }; const line = buildEvent(event); appendLine(path.join(dir, 'events.jsonl'), line); state.state = kind === 'running' ? 'running' : 'interrupted'; state.revision = 2; state.lastEventSeq = 2; state.lastEventHash = lineHash(line); fs.writeFileSync(stateFile, JSON.stringify(state)); }
      const before = fs.readFileSync(path.join(dir, 'state.json'));
      const treeBefore = snapshot(dir);
      const actions = await ctx.coordinator.recover({ dryRun: false });
      const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      if (kind === 'dead-validating') { assert.equal(state.state, 'queued'); assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').at(-1)!).op, 'recovered'); }
      else if (kind === 'dead-cancelling') assert.equal(state.state, 'cancelled');
      else { assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before); assert.ok(actions.length > 0); }
      if (kind === 'running') {
        assert.ok(actions.some(action => action.code === 'INTEGRITY_FAILED' && action.detail.includes('running state has no execution lease')));
        assert.deepEqual(snapshot(dir), treeBefore, 'running without a lease remains byte-identical');
      }
      if (kind === 'interrupted') {
        assert.ok(actions.some(action => action.code === 'INTERRUPTED_NO_LEASE' && action.action === null));
      }
      if (kind === 'unknown') assert.ok(actions.some(action => action.detail.includes('held-unknown')));
      if (kind === 'missing') assert.ok(actions.some(action => action.code === 'CLAIM_INCONSISTENT'));
    } finally { ctx.close(); }
  }
});

test('dead and other-host coordinator locks require the prescribed break policy', async () => {
  const ctx = context();
  try {
    const lockFile = path.join(ctx.home, 'coordinator/coordinator.lock');
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    const identity = currentIdentity();
    const base = { contract: 'reel.agentlock/v1', kind: 'coordinator', instanceId: 'dead-coordinator', pid: 2147483000, hostname: identity.hostname, platform: process.platform, processStart: null, createdAt: new Date().toISOString(), command: 'test', agentVersion: 'test' };
    fs.writeFileSync(lockFile, JSON.stringify(base));
    const dead = await ctx.coordinator.recover({ dryRun: false });
    assert.ok(dead.some(action => action.code === 'DEAD_COORDINATOR_LOCK'));
    assert.ok(fs.existsSync(`${lockFile}.broken-dead-coordinator`));
    const remote = { ...base, instanceId: 'remote-coordinator', hostname: 'other-host' };
    fs.writeFileSync(lockFile, JSON.stringify(remote));
    await assert.rejects(ctx.coordinator.recover({ dryRun: false }), { code: 'LOCK_NOT_BREAKABLE' });
    const broken = await ctx.coordinator.recover({ dryRun: false, breakLock: 'remote-coordinator' });
    assert.ok(broken.some(action => action.code === 'QUEUE_REBUILT'));
    assert.ok(fs.existsSync(`${lockFile}.broken-remote-coordinator`));
  } finally { ctx.close(); }
});

test('incoming folders, temporary files and stale queues are handled conservatively', async () => {
  const ctx = context();
  try {
    const dir = await create(ctx);
    const jobs = path.join(ctx.home, 'jobs');
    const coordinatorDir = path.join(ctx.home, 'coordinator');
    fs.mkdirSync(coordinatorDir, { recursive: true });
    const emptyIncoming = path.join(jobs, '.incoming-empty'); fs.mkdirSync(emptyIncoming);
    const deadIncoming = path.join(jobs, '.incoming-dead'); fs.mkdirSync(deadIncoming);
    fs.writeFileSync(path.join(deadIncoming, 'job.json'), JSON.stringify({ identity: { ...currentIdentity(), pid: 2147483000, instanceId: 'dead-stage' } }));
    const unknownIncoming = path.join(jobs, '.incoming-unknown'); fs.mkdirSync(unknownIncoming);
    fs.writeFileSync(path.join(unknownIncoming, 'job.json'), '{');
    fs.writeFileSync(path.join(coordinatorDir, '.queue.tmp'), 'tmp');
    fs.rmSync(path.join(coordinatorDir, 'queue.json'), { force: true });
    const actions = await ctx.coordinator.recover({ dryRun: false });
    assert.equal(fs.existsSync(emptyIncoming), false);
    assert.equal(fs.existsSync(deadIncoming), false);
    assert.equal(fs.existsSync(unknownIncoming), true);
    assert.equal(fs.existsSync(path.join(coordinatorDir, '.queue.tmp')), false);
    assert.ok(actions.some(action => action.code === 'INCOMING_HELD_UNKNOWN' && action.action === null));
    assert.equal(JSON.parse(fs.readFileSync(path.join(coordinatorDir, 'queue.json'), 'utf8')).entries[0].id, 'orbit-test');
    assert.ok(fs.existsSync(dir));
  } finally { ctx.close(); }
});

test('live and unknown job locks are report-only', async () => {
  const ctx = context();
  let lock: Awaited<ReturnType<typeof acquireLock>> | undefined;
  try {
    const dir = await create(ctx);
    const jobLock = path.join(dir, 'job.lock');
    lock = await acquireLock(jobLock, 'job', { waitMs: 0, command: 'test' });
    const before = fs.readFileSync(path.join(dir, 'state.json'));
    const live = await ctx.coordinator.recover({ dryRun: false });
    assert.ok(live.some(action => action.code === 'JOB_LOCKED' && action.detail.includes('held-live')));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
    await lock.release(); lock = undefined;
    fs.writeFileSync(jobLock, JSON.stringify({ contract: 'reel.agentlock/v1', kind: 'job', instanceId: 'remote-job', pid: 99, hostname: 'other-host', platform: 'linux', processStart: null, createdAt: new Date().toISOString(), command: 'remote', agentVersion: 'test' }));
    const unknown = await ctx.coordinator.recover({ dryRun: false });
    assert.ok(unknown.some(action => action.code === 'JOB_LOCKED' && action.detail.includes('held-unknown')));
    assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), before);
  } finally { await lock?.release(); ctx.close(); }
});

test('coordinator lock classifications, leftovers and queue rebuild follow recovery rules', async () => {
  const ctx = context();
  let held: Awaited<ReturnType<typeof acquireLock>> | undefined;
  try {
    const dir = await create(ctx);
    fs.mkdirSync(path.join(ctx.home, 'coordinator'), { recursive: true });
    held = await acquireLock(path.join(ctx.home, 'coordinator/coordinator.lock'), 'coordinator', { waitMs: 0, command: 'test' });
    await assert.rejects(ctx.coordinator.recover({ dryRun: false }), { code: 'COORDINATOR_LOCKED' });
    await held.release(); held = undefined;
    fs.writeFileSync(path.join(dir, '.orphan.tmp'), 'x');
    fs.writeFileSync(path.join(ctx.home, 'coordinator/queue.json'), 'garbage');
    const actions = await ctx.coordinator.recover({ dryRun: false });
    assert.ok(actions.some(action => action.code === 'LEFTOVER_TEMP'));
    assert.equal(fs.existsSync(path.join(dir, '.orphan.tmp')), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.home, 'coordinator/queue.json'), 'utf8')).entries[0].id, 'orbit-test');
  } finally { await held?.release(); ctx.close(); }
});
