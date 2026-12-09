import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { validateDocument } from '../src/contracts/registry.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const cli = path.join(root, 'dist/src/agent/cli.js');
const fixture = path.join(root, 'tests/fixtures/agent/job.json');
const holderScript = path.join(root, 'dist/tests/helpers/agent-lock-holder.js');
function tempHome(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-jobs-')); }
function clean(home: string): void { fs.rmSync(home, { recursive: true, force: true }); }
function invoke(args: string[], home: string) {
  return spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, REEL_AGENT_HOME: home } });
}
function json(stdout: string): any { return JSON.parse(stdout); }
function invokeAsync(args: string[], home: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd: root, env: { ...process.env, REEL_AGENT_HOME: home } });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve({ status, stdout, stderr }));
  });
}

 test('help documents job/coordinator commands and exit codes; unavailable run is usage', () => {
  const home = tempHome();
  try {
    const help = invoke(['help'], home);
    assert.equal(help.status, 0);
    for (const command of ['job submit', 'job list', 'job status', 'job cancel', 'coordinator status', 'coordinator recover']) assert.ok(help.stdout.includes(command));
    assert.match(help.stdout, /Exit codes:[^\n]*\b3\b/);
    assert.match(help.stdout, /not executed|nothing renders/i);
    const unavailable = invoke(['job', 'run', 'orbit-test'], home);
    assert.equal(unavailable.status, 2);
  } finally { clean(home); }
});

test('submit is canonical/idempotent, list/status expose public job state, and cancel preserves terminal jobs', () => {
  const home = tempHome();
  try {
    const args = ['job', 'submit', fixture];
    const created = invoke(args, home);
    assert.equal(created.status, 0, created.stderr);
    assert.match(created.stdout, /^created orbit-test \(ready\)\n$/);
    const eventsPath = path.join(home, 'jobs/orbit-test/events.jsonl');
    const eventLines = fs.readFileSync(eventsPath, 'utf8').trim().split('\n');
    const existing = invoke(args, home);
    assert.equal(existing.status, 0, existing.stderr);
    assert.match(existing.stdout, /^existing orbit-test \(ready\)\n$/);
    assert.equal(fs.readFileSync(eventsPath, 'utf8').trim().split('\n').length, eventLines.length);
    const manifest = JSON.parse(fs.readFileSync(fixture, 'utf8'));
    const reformatted = path.join(home, 'same.json');
    fs.writeFileSync(reformatted, `${JSON.stringify(Object.fromEntries(Object.entries(manifest).reverse()), null, 2).replaceAll('\n', '\r\n')}\r\n`);
    assert.equal(invoke(['job', 'submit', reformatted], home).status, 0);
    const changed = { ...manifest, limits: { ...manifest.limits, timeoutSec: 3599 } };
    fs.writeFileSync(reformatted, JSON.stringify(changed));
    const conflict = invoke(['job', 'submit', reformatted, '--json'], home);
    assert.equal(conflict.status, 1);
    assert.equal(json(conflict.stdout).error.code, 'JOB_ID_CONFLICT');
    const listed = invoke(['job', 'list'], home);
    assert.equal(listed.status, 0); assert.match(listed.stdout, /orbit-test.*ready/);
    assert.equal(invoke(['job', 'list', '--state', 'ready', '--json'], home).status, 0);
    const status = invoke(['job', 'status', 'orbit-test'], home);
    assert.equal(status.status, 0); assert.match(status.stdout, /State: ready/);
    assert.equal(invoke(['job', 'status', 'orbit-test', '--events'], home).status, 0);
    const statusJson = invoke(['job', 'status', 'orbit-test', '--events', '--json'], home);
    const doc = json(statusJson.stdout);
    assert.equal(statusJson.status, 0); assert.equal(doc.record.id, 'orbit-test'); assert.equal(doc.state.state, 'ready');
    assert.ok(Array.isArray(doc.events)); assert.equal(doc.consistency, 'consistent'); assert.ok(Array.isArray(doc.findings));
    const cancelled = invoke(['job', 'cancel', 'orbit-test'], home);
    assert.equal(cancelled.status, 0); assert.match(cancelled.stdout, /cancelled/);
    const stateFile = path.join(home, 'jobs/orbit-test/state.json'); const snapshot = fs.readFileSync(stateFile, 'utf8');
    assert.equal(invoke(['job', 'cancel', 'orbit-test'], home).status, 0); assert.equal(fs.readFileSync(stateFile, 'utf8'), snapshot);
    const unknown = invoke(['job', 'cancel', 'unknown', '--json'], home);
    assert.equal(unknown.status, 1); assert.equal(json(unknown.stdout).error.code, 'JOB_NOT_FOUND');
  } finally { clean(home); }
});

test('manifest rejection is side-effect free; environment validation failure creates failed job', () => {
  const home = tempHome();
  try {
    const bad = path.join(home, 'bad.json');
    const manifest = JSON.parse(fs.readFileSync(fixture, 'utf8'));
    fs.writeFileSync(bad, JSON.stringify({ ...manifest, id: 'bad-structure', extra: true }));
    const invalid = invoke(['job', 'submit', bad, '--json'], home);
    assert.equal(invalid.status, 1); assert.equal(json(invalid.stdout).error.code, 'JOB_INVALID');
    assert.equal(fs.existsSync(path.join(home, 'jobs/bad-structure')), false);
    fs.writeFileSync(bad, '{"id":"dupe","id":"dupe"}');
    assert.equal(invoke(['job', 'submit', bad, '--json'], home).status, 1);
    assert.equal(fs.existsSync(path.join(home, 'jobs/dupe')), false);
    const failed = { ...manifest, id: 'bad-engine', ext: { blender: { ...manifest.ext.blender, engine: 'eevee' } } };
    fs.writeFileSync(bad, JSON.stringify(failed));
    const result = invoke(['job', 'submit', bad], home);
    assert.equal(result.status, 1); assert.match(result.stdout, /created bad-engine \(failed\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'jobs/bad-engine/state.json'), 'utf8')).state, 'failed');
    const terminal = invoke(['job', 'cancel', 'bad-engine', '--json'], home);
    assert.equal(terminal.status, 1); assert.equal(json(terminal.stdout).error.code, 'JOB_TERMINAL');
  } finally { clean(home); }
});

test('coordinator status validates; dry-run and read-only commands leave absent home absent', () => {
  const home = path.join(os.tmpdir(), `agent-cli-jobs-absent-${process.pid}-${Date.now()}`);
  try {
    const status = invoke(['coordinator', 'status', '--json'], home);
    assert.equal(status.status, 0, status.stderr);
    assert.equal(validateDocument(json(status.stdout), 'agentcoordinator', 'test').ok, true);
    const before = fs.existsSync(home) ? fs.readdirSync(home, { recursive: true }) : [];
    assert.equal(invoke(['coordinator', 'recover', '--dry-run', '--json'], home).status, 0);
    assert.deepEqual(fs.existsSync(home) ? fs.readdirSync(home, { recursive: true }) : [], before);
    for (const command of [['job', 'list'], ['job', 'status', 'missing'], ['coordinator', 'status'], ['coordinator', 'recover', '--dry-run']]) invoke(command, home);
    assert.equal(fs.existsSync(home), false);
  } finally { clean(home); }
});

test('real live coordinator lock reports exit 3 and recovery breaks it after owner exits', async () => {
  const home = tempHome(); const lockFile = path.join(home, 'coordinator/coordinator.lock');
  let holder: ReturnType<typeof spawn> | undefined;
  try {
    fs.mkdirSync(path.dirname(lockFile), { recursive: true });
    holder = spawn(process.execPath, [holderScript, lockFile, 'coordinator', '30000'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('holder did not become ready')), 5000);
      holder!.stdout!.on('data', chunk => { if (String(chunk).includes('ready')) { clearTimeout(timeout); resolve(); } });
      holder!.once('error', reject);
    });
    const statusPromise = invokeAsync(['coordinator', 'status', '--json'], home);
    const blocked = invoke(['job', 'submit', fixture, '--json'], home);
    const status = await statusPromise;
    assert.equal(status.status, 0); assert.equal(json(status.stdout).lock.state, 'held-live');
    assert.equal(blocked.status, 3); assert.equal(json(blocked.stdout).error.code, 'COORDINATOR_LOCKED'); assert.equal(blocked.stderr, '');
    holder.kill('SIGKILL'); await new Promise(resolve => holder!.once('exit', resolve)); holder = undefined;
    const recovered = invoke(['coordinator', 'recover', '--json'], home);
    assert.equal(recovered.status, 0, recovered.stderr); assert.ok(json(recovered.stdout).actions.some((action: any) => action.code === 'DEAD_COORDINATOR_LOCK'));
  } finally { if (holder) holder.kill(); clean(home); }
});
