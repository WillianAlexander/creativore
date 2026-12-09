import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireLock, breakLock, inspectLock } from '../src/agent/store/lock.js';

interface ChildRun {
  child: ChildProcess;
  lines: string[];
  errors: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startHelper(args: string[]): ChildRun {
  const helper = path.join(import.meta.dirname, 'helpers/agent-lock-holder.js');
  const child = spawn(process.execPath, [helper, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines: string[] = [];
  const errors: string[] = [];
  child.stderr!.on('data', chunk => errors.push(chunk.toString()));
  let pending = '';
  child.stdout!.on('data', chunk => {
    pending += chunk.toString();
    const pieces = pending.split(/\r?\n/);
    pending = pieces.pop() ?? '';
    lines.push(...pieces);
  });
  return {
    child,
    lines,
    errors,
    exited: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))),
  };
}

async function waitForLines(runs: ChildRun[], line: string): Promise<void> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (runs.every(run => run.lines.includes(line))) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`children did not print ${line}`);
}

async function withinTimeout<T>(promise: Promise<T>, runs: ChildRun[], timeoutMs = 20000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          for (const run of runs) run.child.kill('SIGKILL');
          reject(new Error(`children exceeded ${timeoutMs} ms`));
        }, timeoutMs);
      }),
    ]);
  } finally { if (timer) clearTimeout(timer); }
}

function startHolder(file: string): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const helper = path.join(import.meta.dirname, 'helpers/agent-lock-holder.js');
    const child = spawn(process.execPath, [helper, file, 'coordinator', '30000'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const timeout = setTimeout(() => reject(new Error('holder did not become ready')), 10000);
    child.stdout!.on('data', chunk => {
      output += chunk.toString();
      if (output.includes('ready\n')) { clearTimeout(timeout); resolve(child); }
    });
    child.once('error', reject);
  });
}

test('live lock holder blocks acquisition, is inspectable and cannot be broken', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lock-'));
  const file = path.join(home, 'coordinator.lock');
  let child: ChildProcess | undefined;
  try {
    child = await startHolder(file);
    const original = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    original.createdAt = new Date(0).toISOString();
    fs.writeFileSync(file, JSON.stringify(original));
    assert.equal((await inspectLock(file)).state, 'held-live');
    await assert.rejects(acquireLock(file, 'coordinator', { waitMs: 100, command: 'test' }), { code: 'COORDINATOR_LOCKED' });
    await assert.rejects(breakLock(file, { allowDead: true }), { code: 'LOCK_NOT_BREAKABLE' });
    child.kill('SIGKILL');
    await new Promise<void>(resolve => child!.once('exit', () => resolve()));
    const dead = await inspectLock(file);
    assert.equal(dead.state, 'held-dead');
    await breakLock(file, { allowDead: true });
    assert.equal(fs.existsSync(`${file}.broken-${dead.holder!.instanceId}`), true);
    const acquired = await acquireLock(file, 'coordinator', { waitMs: 100, command: 'test' });
    await acquired.release();
  } finally {
    child?.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('other-host lock is unknown and only an exact instance id permits break', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lock-'));
  const file = path.join(home, 'job.lock');
  const doc = { contract: 'reel.agentlock/v1', kind: 'job', instanceId: 'remote-id', pid: 42, hostname: 'elsewhere', platform: 'linux', processStart: null, createdAt: new Date(0).toISOString(), command: 'remote', agentVersion: 'test' };
  try {
    fs.writeFileSync(file, JSON.stringify(doc));
    assert.equal((await inspectLock(file)).state, 'held-unknown');
    await assert.rejects(breakLock(file, { allowDead: true }), { code: 'LOCK_NOT_BREAKABLE' });
    await breakLock(file, { allowDead: true, instanceId: 'remote-id' });
    assert.equal(fs.existsSync(`${file}.broken-remote-id`), true);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('concurrent acquisitions on a free lock have one winner', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lock-'));
  const file = path.join(home, 'race.lock');
  try {
    const results = await Promise.allSettled([
      acquireLock(file, 'coordinator', { waitMs: 250, command: 'race-a' }),
      acquireLock(file, 'coordinator', { waitMs: 250, command: 'race-b' }),
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(results.filter(result => result.status === 'rejected').length, 1);
    const winner = results.find(result => result.status === 'fulfilled');
    await (winner as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireLock>>>).value.release();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('four real contenders race for a lock and exactly one wins', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lock-race-'));
  const file = path.join(home, 'coordinator.lock');
  const runs = Array.from({ length: 4 }, () => startHelper(['try', file, 'coordinator', '0', '300']));
  try {
    await waitForLines(runs, 'waiting');
    fs.writeFileSync(`${file}.go`, 'go');
    const results = await withinTimeout(Promise.all(runs.map(run => run.exited)), runs);
    assert.equal(results.filter(result => result.code === 0).length, 1);
    assert.equal(results.filter(result => result.code === 3).length, 3);
    assert.equal(runs.flatMap(run => run.lines).filter(line => line.startsWith('won ')).length, 1);
    assert.equal(runs.flatMap(run => run.lines).filter(line => line === 'lost').length, 3);
    assert.equal(fs.existsSync(file), false);
    const lock = await acquireLock(file, 'coordinator', { waitMs: 100, command: 'after race' });
    await lock.release();
  } finally {
    for (const run of runs) run.child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('four real contenders serialize through a lock without overlapping holders', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lock-queue-'));
  const file = path.join(home, 'job.lock');
  const runs = Array.from({ length: 4 }, () => startHelper(['try', file, 'job', '2000', '200']));
  try {
    await waitForLines(runs, 'waiting');
    fs.writeFileSync(`${file}.go`, 'go');
    const results = await withinTimeout(Promise.all(runs.map(run => run.exited)), runs);
    assert.ok(results.every(result => result.code === 0), JSON.stringify({ results, output: runs.map(run => ({ lines: run.lines, errors: run.errors })) }));
    assert.equal(runs.flatMap(run => run.lines).filter(line => line.startsWith('won ')).length, 4);
    const lines = fs.readFileSync(`${file}.log`, 'utf8').trim().split(/\r?\n/);
    let active: string | null = null;
    for (const line of lines) {
      const [op, id] = line.split(' ');
      if (op === 'start') { assert.equal(active, null); active = id!; }
      else { assert.equal(op, 'end'); assert.equal(active, id); active = null; }
    }
    assert.equal(active, null);
    assert.equal(lines.length, 8);
    assert.equal(fs.existsSync(file), false);
  } finally {
    for (const run of runs) run.child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('real-process atomic writers leave one complete document and no temp files', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-atomic-writers-'));
  const target = path.join(home, 'report.json');
  const runs = ['writer-a', 'writer-b', 'writer-c'].map(writer => startHelper(['write', target, writer]));
  try {
    await waitForLines(runs, 'waiting');
    fs.writeFileSync(`${target}.go`, 'go');
    const results = await withinTimeout(Promise.all(runs.map(run => run.exited)), runs);
    assert.ok(results.every(result => result.code === 0));
    const document = JSON.parse(fs.readFileSync(target, 'utf8')) as { writer: string; i: number; padding: string };
    assert.ok(['writer-a', 'writer-b', 'writer-c'].includes(document.writer));
    assert.equal(document.i, 29);
    assert.equal(document.padding.length, 64 * 1024);
    assert.deepEqual(fs.readdirSync(home).filter(name => name.endsWith('.tmp')), []);
  } finally {
    for (const run of runs) run.child.kill('SIGKILL');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('invalid lock files are preserved and refused', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lock-'));
  const file = path.join(home, 'bad.lock');
  try {
    fs.writeFileSync(file, '{');
    assert.equal((await inspectLock(file)).state, 'invalid');
    await assert.rejects(acquireLock(file, 'job', { waitMs: 0, command: 'test' }), { code: 'LOCK_NOT_BREAKABLE' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
