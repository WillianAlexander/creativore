import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { inspectProcess, processStartOf } from '../src/agent/exec/procinfo.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const cli = path.join(root, 'dist/src/agent/cli.js');
const fixture = path.join(root, 'tests/fixtures/agent/job.json');
const blender = path.join(root, '.tools', process.platform === 'win32' ? 'win/blender-4.5.17-windows-x64/blender.exe' : 'linux/blender-4.5.17-linux-x64/blender');
const skipBlender = fs.existsSync(blender) ? false : 'packaged Blender unavailable';
function home(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-exec-')); }
function clean(dir: string): void { fs.rmSync(dir, { recursive: true, force: true }); }
function invoke(args: string[], dir: string) { return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, REEL_AGENT_HOME: dir } }); }
function json(text: string): any { return JSON.parse(text); }
function manifest(id: string, engine = 'cycles', frames = 2, samples = 1, device = 'cpu', width = 64, height = 36): string {
  const doc = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  doc.id = id; doc.profile.width = width; doc.profile.height = height; doc.profile.frames = { start: 1, end: frames };
  doc.ext.blender.engine = engine; doc.ext.blender.samples = samples; doc.ext.blender.device = device; doc.ext.blender.denoise = false; doc.limits.timeoutSec = 900;
  return JSON.stringify(doc);
}
function submit(id: string, dir: string, text = manifest(id)): void {
  const file = path.join(dir, `${id}.json`); fs.writeFileSync(file, text);
  const result = invoke(['job', 'submit', file, '--json'], dir); assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
}

test('7.3 help, idle, unsupported GPU backend, real run, publication verify, summary, tamper and resume', { skip: skipBlender, timeout: 900000 }, () => {
  const dir = home();
  try {
    const help = invoke(['help'], dir);
    assert.equal(help.status, 0);
    for (const command of ['job run', 'job resume', 'artifacts verify']) assert.ok(help.stdout.includes(command));
    assert.match(help.stdout, /130/); assert.match(help.stdout, /Cycles CPU/i); assert.match(help.stdout, /GPU.*Eevee/i);
    const idle = invoke(['job', 'run', '--json'], dir); assert.equal(idle.status, 0); assert.equal(json(idle.stdout).outcome, 'idle');
    submit('cli-gpu', dir, manifest('cli-gpu', 'cycles', 2, 1, 'verified-gpu'));
    const refused = invoke(['job', 'run', 'cli-gpu', '--json'], dir); assert.equal(refused.status, 1); assert.equal(json(refused.stdout).outcome, 'not-runnable');
    assert.match(json(refused.stdout).reason, /BACKEND_UNSUPPORTED_BY_TEMPLATE/);
    assert.equal(json(fs.readFileSync(path.join(dir, 'jobs/cli-gpu/state.json'), 'utf8')).state, 'ready');
    const verified = invoke(['doctor', '--verify', '--json'], dir); assert.equal(verified.status, 0, verified.stderr);
    submit('cli-real', dir);
    const run = invoke(['job', 'run', '--once', 'cli-real', '--json'], dir); assert.equal(run.status, 0, run.stderr); assert.equal(json(run.stdout).outcome, 'succeeded');
    const status = invoke(['job', 'status', 'cli-real', '--json'], dir); assert.equal(status.status, 0);
    const statusDoc = json(status.stdout); assert.equal(statusDoc.state.state, 'succeeded');
    assert.equal(statusDoc.result.executionId, statusDoc.state.execution.executionId);
    assert.equal(statusDoc.result.frames, 2); assert.match(statusDoc.result.artifactsSha256, /^[0-9a-f]{64}$/);
    assert.equal(statusDoc.attempt.attempt, 1); assert.equal(statusDoc.attempt.outcome, 'succeeded');
    const result = invoke(['artifacts', 'verify', 'cli-real', '--json'], dir); assert.equal(result.status, 0); assert.equal(json(result.stdout).status, 'published');
    const frame = path.join(dir, 'jobs/cli-real/artifacts/result/frames/frame_0001.png'); fs.appendFileSync(frame, 'tamper');
    const corrupt = invoke(['artifacts', 'verify', 'cli-real', '--json'], dir); assert.equal(corrupt.status, 1); assert.equal(json(corrupt.stdout).status, 'corrupt');
    const resume = invoke(['job', 'resume', 'cli-real', '--json'], dir); assert.equal(resume.status, 1); assert.equal(json(resume.stdout).error.code, 'NOT_RESUMABLE');
  } finally { clean(dir); }
});

test('job run reports a live execution lease as exit 3 without changing ready state', { skip: skipBlender, timeout: 600000 }, async () => {
  const dir = home(); let holder: ReturnType<typeof spawn> | undefined;
  try {
    assert.equal(invoke(['doctor', '--verify', '--json'], dir).status, 0);
    submit('cli-locked', dir);
    const statePath = path.join(dir, 'jobs/cli-locked/state.json'); const state = json(fs.readFileSync(statePath, 'utf8'));
    const executionId = crypto.randomUUID();
    holder = spawn(process.execPath, [path.join(root, 'dist/tests/helpers/agent-child.js'), '--reel-execution', executionId], { cwd: root, stdio: 'ignore' });
    assert.ok(holder.pid);
    const processStart = await processStartOf(holder.pid!);
    const lease = { contract: 'reel.agentlease/v1', jobId: 'cli-locked', leaseId: crypto.randomUUID(), executionId, attempt: 1, startRevision: state.revision, executor: { instanceId: crypto.randomUUID(), pid: holder.pid, hostname: os.hostname(), platform: process.platform, processStart, at: new Date().toISOString() }, child: null, createdAt: new Date().toISOString() };
    fs.writeFileSync(path.join(dir, 'jobs/cli-locked/execution.lease'), JSON.stringify(lease));
    const result = invoke(['job', 'run', 'cli-locked', '--json'], dir); assert.equal(result.status, 3); assert.equal(json(result.stdout).error.code, 'LEASE_HELD');
    assert.equal(json(fs.readFileSync(statePath, 'utf8')).state, 'ready');
  } finally { if (holder?.pid) { try { process.kill(holder.pid, 'SIGKILL'); } catch {} } clean(dir); }
});

test('SIGINT interrupts a real CLI render and stops Blender', { skip: skipBlender || process.platform === 'win32' ? 'Windows cannot deliver SIGINT to a child CLI; Linux-only cancellation check' : false, timeout: 900000 }, async () => {
  const dir = home(); let child: ReturnType<typeof spawn> | undefined; let childClosed: Promise<number | null> | undefined;
  try {
    assert.equal(invoke(['doctor', '--verify', '--json'], dir).status, 0);
    submit('cli-interrupt', dir, manifest('cli-interrupt', 'cycles', 24, 64, 'cpu', 160, 90));
    child = spawn(process.execPath, [cli, 'job', 'run', 'cli-interrupt', '--json'], { cwd: root, env: { ...process.env, REEL_AGENT_HOME: dir }, stdio: ['ignore', 'pipe', 'pipe'] });
    childClosed = new Promise(resolve => child!.once('close', resolve));
    let stdout = ''; child.stdout!.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    const deadline = Date.now() + 300000; let lease: any; let runningProgress: any; let lastStatus = '';
    while (Date.now() < deadline && child.exitCode === null) {
      const file = path.join(dir, 'jobs/cli-interrupt/execution.lease');
      if (fs.existsSync(file)) lease = json(fs.readFileSync(file, 'utf8'));
      const status = invoke(['job', 'status', 'cli-interrupt', '--json'], dir);
      lastStatus = `${status.status}: ${status.stdout} ${status.stderr}`;
      if (status.status === 0) {
        const doc = json(status.stdout);
        if (doc.progress?.completedFrames >= 1) { runningProgress = doc.progress; break; }
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    assert.ok(lease?.child, `Blender lease should be recorded; ${lastStatus}`);
    assert.ok(runningProgress, `job status did not expose completed progress; ${lastStatus}`);
    for (const key of ['attempt', 'completedFrames', 'totalFrames', 'lastFrameAt']) assert.ok(key in runningProgress);
    child.kill('SIGINT');
    const exitStatus = await childClosed!;
    assert.equal(exitStatus, 130, stdout);
    assert.equal(json(fs.readFileSync(path.join(dir, 'jobs/cli-interrupt/state.json'), 'utf8')).state, 'interrupted');
    assert.equal((await inspectProcess(lease.child.pid)).status, 'gone');
  } finally {
    if (child && child.exitCode === null) { child.kill('SIGKILL'); await childClosed; }
    clean(dir);
  }
});
