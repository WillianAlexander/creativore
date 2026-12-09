import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { runProcess } from '../src/process/runner.js';
import { acquireLease, breakOrphanLease, classifyLease, readLease, recordChild, releaseLease } from '../src/agent/exec/lease.js';
import { inspectProcess, killProcessTree, processStartOf } from '../src/agent/exec/procinfo.js';

interface RunningChild {
  child: ChildProcess;
  pid: number;
  marker: string;
  grandchild?: number;
  completion?: Promise<unknown>;
}

const helper = path.join(import.meta.dirname, 'helpers/agent-child.js');
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lease-'));

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function verifyMarker(pid: number, marker: string): Promise<boolean> {
  const info = await withTimeout(inspectProcess(pid), 12000, `inspect ${pid} timed out`);
  return info.status === 'exists' && info.commandLine?.includes(marker) === true;
}

async function waitGone(pid: number): Promise<boolean> {
  return withTimeout((async () => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      const info = await withTimeout(inspectProcess(pid), 12000, `inspect ${pid} timed out`);
      if (info.status === 'gone') return true;
      await sleep(50);
    }
    return (await withTimeout(inspectProcess(pid), 12000, `inspect ${pid} timed out`)).status === 'gone';
  })(), 25000, `waiting for pid ${pid} to exit timed out`);
}

async function startWithRunner(spawnGrandchild = false): Promise<RunningChild> {
  const marker = crypto.randomUUID();
  const args = [helper, '--reel-execution', marker];
  if (spawnGrandchild) args.push('--spawn-grandchild');
  let spawnedPid: number | undefined;
  let resolveReady!: (running: RunningChild) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<RunningChild>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const completion = runProcess(process.execPath, args, {
    timeoutMs: 30000,
    onSpawn: pid => { spawnedPid = pid; },
    onLine: (_stream, line) => {
      if (!line.startsWith('ready ')) return;
      const parts = line.split(' ');
      if (spawnedPid === undefined) { rejectReady(new Error('runner did not report spawned pid')); return; }
      const childProcess = {
        pid: spawnedPid,
        exitCode: null,
        signalCode: null,
        kill: (signal: NodeJS.Signals) => { try { process.kill(spawnedPid!, signal); return true; } catch { return false; } },
      } as unknown as ChildProcess;
      resolveReady({ child: childProcess, pid: spawnedPid, marker, grandchild: parts[3] ? Number(parts[3]) : undefined, completion });
    },
  });
  completion.then(result => {
    if (!result.ok) rejectReady(new Error(`helper exited before ready: ${result.stderr}`));
  });
  try {
    return await withTimeout(ready, 12000, 'runner helper did not become ready');
  } catch (error) {
    if (spawnedPid !== undefined && await verifyMarker(spawnedPid, marker)) {
      await withTimeout(killProcessTree(spawnedPid), 12000, 'failed to clean up runner helper');
    }
    await withTimeout(completion, 12000, 'runner helper did not stop');
    throw error;
  }
}

async function spawnLongChild(spawnGrandchild = false): Promise<RunningChild> {
  const marker = crypto.randomUUID();
  const args = [helper, '--reel-execution', marker];
  if (spawnGrandchild) args.push('--spawn-grandchild');
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let output = '';
  const ready = new Promise<RunningChild>((resolve, reject) => {
    child.stdout!.on('data', chunk => {
      output += chunk.toString();
      const line = output.split(/\r?\n/)[0]!;
      if (!line.startsWith('ready ')) return;
      const parts = line.split(' ');
      resolve({ child, pid: Number(parts[1]), marker, grandchild: parts[3] ? Number(parts[3]) : undefined });
    });
    child.once('error', reject);
  });
  try {
    return await withTimeout(ready, 12000, `helper did not become ready: ${output}`);
  } catch (error) {
    child.kill('SIGKILL');
    child.stdout?.destroy();
    child.stderr?.destroy();
    throw error;
  }
}

function leaseArgs(jobId = 'lease-test') {
  return { jobId, attempt: 1, startRevision: 3, executionId: crypto.randomUUID() };
}

function writeLease(jobDir: string, fields: Partial<Record<string, any>> = {}): string {
  const leaseId = fields.leaseId ?? crypto.randomUUID();
  const now = new Date().toISOString();
  const doc = {
    contract: 'reel.agentlease/v1', jobId: 'lease-test', leaseId, executionId: crypto.randomUUID(), attempt: 1, startRevision: 3,
    executor: { instanceId: 'dead-instance', pid: 2147483000, hostname: os.hostname(), platform: process.platform, processStart: 'definitely-not-current', at: now },
    child: null, createdAt: now, ...fields,
  };
  fs.writeFileSync(path.join(jobDir, 'execution.lease'), JSON.stringify(doc));
  return leaseId;
}

async function stop(child: RunningChild | undefined): Promise<void> {
  if (!child) return;
  if (await verifyMarker(child.pid, child.marker)) {
    await withTimeout(killProcessTree(child.pid), 12000, `failed to kill helper ${child.pid}`);
  }
  if (child.completion) {
    await withTimeout(child.completion, 12000, `runner did not finish for ${child.pid}`);
  } else {
    const current = await withTimeout(inspectProcess(child.pid), 12000, `helper ${child.pid} inspection timed out`);
    if (current.status !== 'gone' && child.child.exitCode === null && child.child.signalCode === null) {
      await withTimeout(once(child.child, 'exit'), 12000, `helper ${child.pid} did not exit`)
        .catch(() => undefined);
    }
    child.child.stdout?.destroy();
    child.child.stderr?.destroy();
  }
  if (child.grandchild && await verifyMarker(child.grandchild, child.marker)) {
    await withTimeout(killProcessTree(child.grandchild), 12000, `failed to kill grandchild ${child.grandchild}`);
  }
  if (child.grandchild) await waitGone(child.grandchild);
  await waitGone(child.pid);
}

test('exclusive lease creation reports holder and leaves the lease unchanged', () => {
  const dir = tempDir();
  try {
    const lease = acquireLease(dir, leaseArgs());
    const file = path.join(dir, 'execution.lease');
    const before = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.throws(() => acquireLease(dir, leaseArgs()), { code: 'LEASE_HELD' });
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'), before);
    const current = readLease(dir);
    assert.ok(current && current !== 'invalid');
    assert.equal(current.leaseId, lease.leaseId);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('three real processes racing lease creation have exactly one winner', { timeout: 45000 }, async () => {
  const dir = tempDir();
  const gate = path.join(dir, 'start');
  const modulePath = pathToFileURL(path.resolve(import.meta.dirname, '../src/agent/exec/lease.js')).href;
  const childRuns = Array.from({ length: 3 }, () => spawn(process.execPath, [
    '-e', `const fs=require('node:fs'); while(!fs.existsSync(${JSON.stringify(gate)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5); import(${JSON.stringify(modulePath)}).then(m=>{try{m.acquireLease(${JSON.stringify(dir)},{jobId:'race-job',attempt:1,startRevision:3,executionId:require('node:crypto').randomUUID()}); console.log('won');}catch(e){console.log(e.code==='LEASE_HELD'?'lost':'error'); if(e.code!=='LEASE_HELD'){console.error(e);process.exitCode=1}}})`
  ], { stdio: ['ignore', 'pipe', 'pipe'] }));
  try {
    const outputs = childRuns.map(child => new Promise<{ stdout: string; stderr: string }>(resolve => {
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr!.on('data', chunk => { stderr += chunk.toString(); });
      child.once('exit', () => resolve({ stdout, stderr }));
    }));
    fs.writeFileSync(gate, 'go');
    const results = await withTimeout(Promise.all(outputs), 20000, 'lease race children did not exit');
    const lines = results.map(result => result.stdout);
    assert.equal(lines.filter(line => line.includes('won')).length, 1, JSON.stringify(results));
    assert.equal(lines.filter(line => line.includes('lost')).length, 2, JSON.stringify(results));
    assert.ok(readLease(dir));
  } finally {
    for (const child of childRuns) {
      if (child.pid) {
        try { process.kill(child.pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only the lease owner can add a child and release its lease', () => {
  const dir = tempDir();
  try {
    const lease = acquireLease(dir, leaseArgs());
    const file = path.join(dir, 'execution.lease');
    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => recordChild(dir, { ...lease, leaseId: 'not-ours' }, { pid: 4, processStart: 'x', marker: 'x' }));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(releaseLease(dir, 'not-ours'), false);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(releaseLease(dir, lease.leaseId), true);
    assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('classifies live, dead, reused, unmarked and remote child identities safely', { timeout: 45000 }, async () => {
  const dir = tempDir();
  let child: RunningChild | undefined;
  try {
    const lease = acquireLease(dir, leaseArgs());
    child = await startWithRunner();
    const start = await withTimeout(processStartOf(child.pid), 12000, 'process start inspection timed out');
    assert.ok(start);
    recordChild(dir, lease, { pid: child.pid, processStart: start, marker: child.marker });
    const doc = readLease(dir);
    assert.ok(doc && doc !== 'invalid');
    assert.equal((await withTimeout(classifyLease(doc), 12000, 'live child classification timed out')).child, 'verified-live');
    doc.child!.marker = 'not-on-command-line';
    assert.equal((await withTimeout(classifyLease(doc), 12000, 'unmarked child classification timed out')).child, 'unknown');
    doc.child!.hostname = 'another-host';
    assert.equal((await withTimeout(classifyLease(doc), 12000, 'remote child classification timed out')).child, 'unknown');
    doc.child!.hostname = os.hostname();
    doc.child!.processStart = `${start}-different`;
    assert.equal((await withTimeout(classifyLease(doc), 12000, 'reused pid classification timed out')).child, 'dead');
    assert.equal((await withTimeout(inspectProcess(child.pid), 12000, 'reused pid probe timed out')).status, 'exists');
    await withTimeout(killProcessTree(child.pid), 12000, 'verified process tree kill timed out');
    assert.equal(await waitGone(child.pid), true);
    assert.equal((await withTimeout(classifyLease(doc), 12000, 'dead child classification timed out')).child, 'dead');
  } finally {
    await stop(child);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executor identity and orphan lease breaking require positive death evidence', { timeout: 45000 }, async () => {
  const dir = tempDir();
  let helperChild: RunningChild | undefined;
  try {
    const live = acquireLease(dir, leaseArgs());
    const liveDoc = readLease(dir);
    assert.ok(liveDoc && liveDoc !== 'invalid');
    assert.equal((await withTimeout(classifyLease(liveDoc), 12000, 'executor classification timed out')).executor, 'live');
    assert.equal(await withTimeout(breakOrphanLease(dir, live.leaseId), 12000, 'live lease break timed out'), false);
    releaseLease(dir, live.leaseId);

    helperChild = await spawnLongChild();
    const childStart = await withTimeout(processStartOf(helperChild.pid), 12000, 'child process start timed out');
    assert.ok(childStart);
    const leaseId = writeLease(dir, { child: { pid: helperChild.pid, processStart: childStart, hostname: os.hostname(), marker: 'no-marker', startedAt: new Date().toISOString() } });
    assert.equal(await withTimeout(breakOrphanLease(dir, leaseId), 12000, 'unknown child lease break timed out'), false);
    assert.equal(fs.existsSync(path.join(dir, 'execution.lease')), true);
    helperChild.child.kill('SIGKILL');
    await withTimeout(once(helperChild.child, 'exit'), 12000, 'test child did not exit');
    helperChild.child.stdout?.destroy();
    helperChild.child.stderr?.destroy();
    assert.equal(await waitGone(helperChild.pid), true);
    helperChild = undefined;
    const deadLease = writeLease(dir);
    const deadDoc = readLease(dir);
    assert.ok(deadDoc && deadDoc !== 'invalid');
    assert.equal((await withTimeout(classifyLease(deadDoc), 12000, 'dead executor classification timed out')).executor, 'dead');
    assert.equal(await withTimeout(breakOrphanLease(dir, deadLease), 12000, 'orphan lease break timed out'), true);
    assert.equal(fs.existsSync(path.join(dir, `execution.lease.broken-${deadLease}`)), true);
  } finally {
    await stop(helperChild);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('kills only a verified process tree', { timeout: 45000 }, async () => {
  let child: RunningChild | undefined;
  try {
    child = await startWithRunner(true);
    assert.ok(child.grandchild);
    assert.equal(await verifyMarker(child.pid, child.marker), true);
    assert.equal(await verifyMarker(child.grandchild!, child.marker), true);
    await withTimeout(killProcessTree(child.pid), 12000, 'verified process tree kill timed out');
    assert.equal(await waitGone(child.pid), true);
    assert.equal(await waitGone(child.grandchild!), true);
  } finally { await stop(child); }
});

test('reports whether a grandchild survives after only its parent is killed', { timeout: 45000 }, async () => {
  let child: RunningChild | undefined;
  try {
    child = await spawnLongChild(true);
    assert.ok(child.grandchild);
    assert.equal(await verifyMarker(child.pid, child.marker), true);
    assert.equal(await verifyMarker(child.grandchild!, child.marker), true);
    child.child.kill('SIGKILL');
    if (child.child.exitCode === null && child.child.signalCode === null) {
      await withTimeout(once(child.child, 'exit'), 12000, `parent ${child.pid} did not exit`);
    }
    child.child.stdout?.destroy();
    child.child.stderr?.destroy();
    assert.equal(await waitGone(child.pid), true, 'parent must be gone before checking its grandchild');
    const grandchildInfo = await withTimeout(inspectProcess(child.grandchild!), 12000, 'grandchild inspection timed out');
    const survived = grandchildInfo.status === 'exists' && grandchildInfo.commandLine?.includes(child.marker) === true;
    console.log(`orphan-grandchild-survived: ${survived}`);
    assert.match(`orphan-grandchild-survived: ${survived}`, /^orphan-grandchild-survived: (true|false)$/);
    if (survived) {
      assert.equal(grandchildInfo.commandLine?.includes(child.marker), true);
      await withTimeout(killProcessTree(child.grandchild!), 12000, 'verified orphan grandchild cleanup timed out');
    }
    assert.equal(await waitGone(child.grandchild!), true);
    child = undefined;
  } finally { await stop(child); }
});

test('inspectProcess reports a gone pid', { timeout: 45000 }, async () => {
  const gone = 2147483000;
  assert.equal((await withTimeout(inspectProcess(gone), 12000, 'gone-pid inspection timed out')).status, 'gone');
});
