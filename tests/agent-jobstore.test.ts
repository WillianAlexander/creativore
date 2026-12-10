import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { JobStore } from '../src/agent/jobs/store.js';
import { buildEvent, type JobEvent } from '../src/agent/jobs/events.js';
import { appendLine } from '../src/agent/store/atomic.js';
import { canonicalSha256 } from '../src/agent/store/canonical.js';
import { readEvents } from '../src/agent/jobs/events.js';
import { currentIdentity } from '../src/agent/store/identity.js';
import { validateDocument } from '../src/contracts/registry.js';

const manifest = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '../../tests/fixtures/agent/job.json'), 'utf8')) as Record<string, unknown>;
const manifestHash = canonicalSha256(manifest);
const identity = currentIdentity();
const claim = { kind: 'validation' as const, instanceId: identity.instanceId, pid: identity.pid, hostname: identity.hostname, platform: identity.platform, processStart: identity.processStart, at: identity.at };
function setup(faults?: { afterEventAppend?: () => void }): { home: string; store: JobStore; close(): void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-jobstore-'));
  return { home, store: new JobStore({ home, lockWaitMs: 100, faults }), close: () => fs.rmSync(home, { recursive: true, force: true }) };
}
function hashes(dir: string): Record<string, string> {
  return Object.fromEntries(['job.json', 'state.json', 'events.jsonl'].map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, file))).digest('hex')]));
}

test('create writes schema-valid initial files and leaves no staging folder', async () => {
  const ctx = setup();
  try {
    const result = await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    assert.equal(result.outcome, 'created');
    const dir = path.join(ctx.home, 'jobs', 'orbit-test');
    for (const [file, kind] of [['job.json', 'agentjobrecord'], ['state.json', 'agentjobstate']] as const) {
      assert.equal(validateDocument(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')), kind, file).ok, true);
    }
    const events = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
    assert.equal(events.length, 1);
    assert.equal(validateDocument(JSON.parse(events[0]!), 'agentjobevent', 'events').ok, true);
    assert.deepEqual(fs.readdirSync(path.join(ctx.home, 'jobs')), ['orbit-test']);
  } finally { ctx.close(); }
});

test('create rejects a pre-existing job symlink as PATH_UNSAFE', async () => {
  const ctx = setup();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-job-outside-'));
  try {
    fs.mkdirSync(path.join(ctx.home, 'jobs'), { recursive: true });
    fs.symlinkSync(outside, path.join(ctx.home, 'jobs', 'orbit-test'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null }), { code: 'PATH_UNSAFE' });
  } finally { ctx.close(); fs.rmSync(outside, { recursive: true, force: true }); }
});

test('create is idempotent and conflicting manifest preserves files', async () => {
  const ctx = setup();
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    const dir = path.join(ctx.home, 'jobs', 'orbit-test');
    const before = hashes(dir);
    assert.equal((await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null })).outcome, 'existing');
    assert.deepEqual(hashes(dir), before);
    await assert.rejects(ctx.store.create(manifest, 'b'.repeat(64), { source: 'local-cli', requestId: null }), { code: 'JOB_ID_CONFLICT' });
    assert.deepEqual(hashes(dir), before);
  } finally { ctx.close(); }
});

test('transition appends linked events and advances state; stale revision writes nothing', async () => {
  const ctx = setup();
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    const state = await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
    assert.equal(state.revision, 2);
    const before = hashes(path.join(ctx.home, 'jobs', 'orbit-test'));
    await assert.rejects(ctx.store.transition('orbit-test', 'ready', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null }), { code: 'REVISION_CONFLICT' });
    assert.deepEqual(hashes(path.join(ctx.home, 'jobs', 'orbit-test')), before);
  } finally { ctx.close(); }
});

test('claim is cleared when validation completes and terminal states reject transitions', async () => {
  const ctx = setup();
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
    const ready = await ctx.store.transition('orbit-test', 'ready', { expectedRevision: 2, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null });
    assert.equal(ready.claim, null);
    const cancelled = await ctx.store.transition('orbit-test', 'cancelled', { expectedRevision: 3, actor: 'cancel', source: 'local-cli', reason: null, requestId: null });
    assert.equal(cancelled.state, 'cancelled');
    await assert.rejects(ctx.store.transition('orbit-test', 'queued', { expectedRevision: 4, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null }), { code: 'JOB_TERMINAL' });
  } finally { ctx.close(); }
});

test('read reports manifest tampering, state ahead, broken history, and ignores an incomplete tail', async () => {
  const ctx = setup();
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    const dir = path.join(ctx.home, 'jobs', 'orbit-test');
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8')) as Record<string, any>;
    record.manifest.profile.width = 1922;
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(record));
    assert.equal((await ctx.store.read('orbit-test')).consistency, 'inconsistent');
    record.manifest = manifest;
    fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(record));
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as Record<string, unknown>;
    state.revision = 2;
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    assert.equal((await ctx.store.read('orbit-test')).findings.some(finding => finding.detail === 'state is ahead of event history'), true);
    state.revision = 1;
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
    fs.appendFileSync(path.join(dir, 'events.jsonl'), 'garbage');
    const tail = readEvents(path.join(dir, 'events.jsonl'));
    assert.equal(tail.tail, 'incomplete');
    assert.equal(tail.events.length, 1);
    assert.equal((await ctx.store.read('orbit-test')).consistency, 'consistent');
    const event = JSON.parse(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n')[0]!) as Record<string, unknown>;
    event.prev = 'f'.repeat(64);
    fs.writeFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify(event)}\n`);
    assert.equal((await ctx.store.read('orbit-test')).consistency, 'inconsistent');
  } finally { ctx.close(); }
});

test('read and verify report corrupt job and state documents, and list preserves valid jobs', async () => {
  const ctx = setup();
  try {
    const secondManifest = { ...manifest, id: 'orbit-other' };
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    await ctx.store.create(secondManifest, canonicalSha256(secondManifest), { source: 'local-cli', requestId: null });
    const root = path.join(ctx.home, 'jobs', 'orbit-test');
    const jobFile = path.join(root, 'job.json');
    const savedRecord = fs.readFileSync(jobFile, 'utf8');
    fs.writeFileSync(jobFile, '{');
    for (const view of [await ctx.store.read('orbit-test'), await ctx.store.verify('orbit-test')]) {
      assert.equal(view.consistency, 'inconsistent');
      assert.equal(view.findings.some(item => item.code === 'INTEGRITY_FAILED' && item.detail.includes('job.json')), true);
    }
    fs.writeFileSync(jobFile, JSON.stringify({ contract: 'reel.agentjobrecord/v1' }));
    assert.equal((await ctx.store.read('orbit-test')).findings.some(item => item.detail.includes('job.json')), true);
    fs.writeFileSync(jobFile, savedRecord);
    const stateFile = path.join(root, 'state.json');
    const savedState = fs.readFileSync(stateFile, 'utf8');
    fs.writeFileSync(stateFile, '{');
    assert.equal((await ctx.store.read('orbit-test')).findings.some(item => item.detail.includes('state.json')), true);
    fs.writeFileSync(stateFile, savedState.replace('"state": "queued"', '"state": "paused"'));
    assert.equal((await ctx.store.verify('orbit-test')).findings.some(item => item.detail.includes('state.json')), true);
    const listing = await ctx.store.list();
    assert.deepEqual(listing.states.map(item => item.id), ['orbit-other']);
    assert.equal(listing.findings.some(item => item.id === 'orbit-test' && item.detail.includes('state.json')), true);
  } finally { ctx.close(); }
});

test('read reports an invalid middle event line as an integrity finding', async () => {
  const ctx = setup();
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    const state = await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
    await ctx.store.transition('orbit-test', 'ready', { expectedRevision: state.revision, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null });
    const eventsFile = path.join(ctx.home, 'jobs', 'orbit-test', 'events.jsonl');
    const lines = fs.readFileSync(eventsFile, 'utf8').trimEnd().split('\n');
    lines[1] = '{';
    fs.writeFileSync(eventsFile, `${lines.join('\n')}\n`);
    const view = await ctx.store.read('orbit-test');
    assert.equal(view.consistency, 'inconsistent');
    assert.equal(view.findings.some(item => item.code === 'INTEGRITY_FAILED' && item.detail.includes('events.jsonl')), true);
  } finally { ctx.close(); }
});

test('execution transitions require and preserve execution identity across cancel and success', async () => {
  const ctx = setup();
  const execution = { leaseId: 'lease-1', executionId: 'execution-1', attempt: 1, startedAt: new Date().toISOString(), artifactsSha256: null };
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
    await ctx.store.transition('orbit-test', 'ready', { expectedRevision: 2, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null });
    await assert.rejects(ctx.store.transition('orbit-test', 'running', { expectedRevision: 3, actor: 'executor', source: 'local-cli', reason: null, requestId: null }), { code: 'INTEGRITY_FAILED' });
    const running = await ctx.store.transition('orbit-test', 'running', { expectedRevision: 3, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
    assert.deepEqual(running.execution, execution);
    const cancelling = await ctx.store.transition('orbit-test', 'cancelling', { expectedRevision: 4, actor: 'cancel', source: 'local-cli', reason: null, requestId: null });
    assert.deepEqual(cancelling.execution, execution);
    const cancelled = await ctx.store.transition('orbit-test', 'cancelled', { expectedRevision: 5, actor: 'executor', source: 'local-cli', reason: null, requestId: null });
    assert.deepEqual(cancelled.execution, execution);
    const event = JSON.parse(fs.readFileSync(path.join(ctx.home, 'jobs', 'orbit-test', 'events.jsonl'), 'utf8').trimEnd().split('\n').at(-1)!);
    assert.deepEqual(event.execution, execution);
  } finally { ctx.close(); }
});

test('running to succeeded retains execution and permits artifacts hash', async () => {
  const ctx = setup();
  const execution = { leaseId: 'lease-2', executionId: 'execution-2', attempt: 2, startedAt: new Date().toISOString(), artifactsSha256: null };
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
    await ctx.store.transition('orbit-test', 'ready', { expectedRevision: 2, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null });
    await ctx.store.transition('orbit-test', 'running', { expectedRevision: 3, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
    const succeeded = await ctx.store.transition('orbit-test', 'succeeded', { expectedRevision: 4, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { ...execution, artifactsSha256: 'a'.repeat(64) } });
    assert.deepEqual(succeeded.execution, { ...execution, artifactsSha256: 'a'.repeat(64) });
  } finally { ctx.close(); }
});

test('new store instance reads persisted state and list skips staging directories', async () => {
  const ctx = setup();
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    fs.mkdirSync(path.join(ctx.home, 'jobs', '.incoming-leftover'));
    const restarted = new JobStore({ home: ctx.home, lockWaitMs: 100 });
    assert.equal((await restarted.read('orbit-test')).consistency, 'consistent');
    const listed = await restarted.list();
    assert.deepEqual(listed.states.map(state => state.id), ['orbit-test']);
  } finally { ctx.close(); }
});

test('a real lock-holder process distinguishes write-in-progress from state-behind', async () => {
  const ctx = setup();
  const lockPath = path.join(ctx.home, 'jobs', 'orbit-test', 'job.lock');
  const helper = path.resolve(import.meta.dirname, 'helpers/agent-lock-holder.js');
  let child: ChildProcess | undefined;
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    child = spawn(process.execPath, [helper, lockPath, 'job', '30000'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout!.on('data', chunk => { output += chunk.toString(); });
    child.stderr!.on('data', chunk => { errors += chunk.toString(); });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`lock holder did not become ready; stdout=${output}; stderr=${errors}`)), 10000);
      child!.stdout!.on('data', () => {
        if (output.includes('ready')) { clearTimeout(timeout); resolve(); }
      });
      child!.once('error', error => { clearTimeout(timeout); reject(error); });
      child!.once('exit', (code, signal) => { clearTimeout(timeout); reject(new Error(`lock holder exited early: ${code}/${signal}; ${errors}`)); });
    });
    const initial = await ctx.store.read('orbit-test');
    const next: JobEvent = { contract: 'reel.agentjobevent/v1', seq: 2, at: new Date().toISOString(), op: 'transition', from: 'queued', to: 'validating', revision: 2, actor: { instanceId: identity.instanceId, pid: identity.pid, source: 'local-cli' }, requestId: null, reason: null, prev: initial.state!.lastEventHash, claim, error: null };
    appendLine(path.join(ctx.home, 'jobs', 'orbit-test', 'events.jsonl'), buildEvent(next));
    const writing = await ctx.store.read('orbit-test');
    assert.equal(writing.consistency, 'write-in-progress');
    assert.equal(writing.findings.some(item => item.code === 'INTEGRITY_FAILED'), false);
    child.kill('SIGKILL');
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('lock holder did not exit after SIGKILL')), 10000);
      child!.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
    child = undefined;
    assert.equal((await ctx.store.read('orbit-test')).consistency, 'state-behind');
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGKILL');
      await new Promise<void>(resolve => {
        const timeout = setTimeout(resolve, 10000);
        child!.once('exit', () => { clearTimeout(timeout); resolve(); });
      });
    }
    ctx.close();
  }
});

test('event append crash is visible as state-behind after lock release', async () => {
  const ctx = setup({ afterEventAppend: () => { throw new Error('simulated crash'); } });
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    await assert.rejects(ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim }), /simulated crash/);
    const view = await ctx.store.read('orbit-test');
    assert.equal(view.consistency, 'state-behind');
    assert.equal(view.state!.revision, 1);
    assert.equal(view.events.length, 2);
  } finally { ctx.close(); }
});

test('resume clears execution state, allows a fresh attempt, and preserves identity within that attempt', async () => {
  const ctx = setup();
  const first = { leaseId: 'lease-resume-1', executionId: 'execution-resume-1', attempt: 1, startedAt: new Date().toISOString(), artifactsSha256: null };
  const next = { leaseId: 'lease-resume-2', executionId: 'execution-resume-2', attempt: 2, startedAt: new Date().toISOString(), artifactsSha256: null };
  try {
    await ctx.store.create(manifest, manifestHash, { source: 'local-cli', requestId: null });
    await ctx.store.transition('orbit-test', 'validating', { expectedRevision: 1, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null, claim });
    await ctx.store.transition('orbit-test', 'ready', { expectedRevision: 2, actor: 'coordinator', source: 'local-cli', reason: null, requestId: null });
    await ctx.store.transition('orbit-test', 'running', { expectedRevision: 3, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: first });
    await ctx.store.transition('orbit-test', 'interrupted', { expectedRevision: 4, actor: 'recover', source: 'recover', reason: 'test interruption', requestId: null });
    const resumed = await ctx.store.transition('orbit-test', 'ready', { expectedRevision: 5, actor: 'resume', source: 'local-cli', reason: 'test resume', requestId: null });
    assert.equal(resumed.execution, null);
    const running = await ctx.store.transition('orbit-test', 'running', { expectedRevision: 6, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: next });
    assert.deepEqual(running.execution, next);
    await assert.rejects(ctx.store.transition('orbit-test', 'interrupted', { expectedRevision: 7, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { ...next, executionId: 'mutated-execution' } }), { code: 'INTEGRITY_FAILED' });
    const events = fs.readFileSync(path.join(ctx.home, 'jobs', 'orbit-test', 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.find((event: any) => event.from === 'interrupted' && event.to === 'ready')?.execution, null);
    assert.deepEqual(events.at(-1).execution, next);
  } finally { ctx.close(); }
});
