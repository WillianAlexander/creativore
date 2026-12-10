import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Coordinator } from '../src/agent/jobs/coordinator.js';
import { Executor } from '../src/agent/exec/executor.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { importAgentFrames, BridgeError } from '../src/bridge/agent-frames.js';
import { main as bridgeMain } from '../src/bridge/cli.js';
import { validateProject } from '../src/contracts/validate.js';
import { ROOT } from './helpers.js';

const config = loadAgentConfig({ repoRoot: ROOT });
const fingerprint = 'a'.repeat(64);
const fake = path.join(import.meta.dirname, 'helpers/fake-blender.js');
const sha = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const artifactsPath = (job: { home: string; id: string }): string => path.join(job.home, 'jobs', job.id, 'artifacts', 'result', 'artifacts.json');

async function newJob(render: boolean) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-agent-'));
  const id = 'orbit-smoke-test';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/agent/job.json'), 'utf8'));
  manifest.id = id;
  manifest.profile = { width: 64, height: 36, fps: 24, frames: { start: 1, end: 4 } };
  const coordinator = new Coordinator({ repoRoot: ROOT, home, config });
  await coordinator.submit(JSON.stringify(manifest), { source: 'local-cli', requestId: null });
  if (render) {
    const caps = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/agent/capabilities.json'), 'utf8'));
    caps.fingerprint = fingerprint;
    caps.blender = { status: 'ok', path: 'fake-blender', version: '4.5.17', hash: 'b'.repeat(64), python: null, requires: config.blender.requires };
    caps.backends.cycles.CPU = { status: 'verified', devices: ['CPU'], ms: 1, error: null };
    caps.verdict.usable = true;
    fs.writeFileSync(path.join(home, 'capabilities.json'), JSON.stringify(caps));
    const executor = new Executor({ repoRoot: ROOT, home, config, blender: { command: process.execPath, argsPrefix: [fake] }, faults: { currentFingerprint: fingerprint } });
    const result = await executor.runOnce({ jobId: id });
    assert.equal(result.outcome, 'succeeded', result.reason);
  }
  return { home, id };
}

const options = (job: { home: string; id: string }, parentDir: string) => ({
  agentHome: job.home, jobId: job.id, parentDir, projectId: 'orbit-film', title: 'Orbit film',
  narration: 'Una secuencia de prueba.', voice: { provider: 'kokoro' as const, voice: 'em_alex', lang: 'es' }, fit: 'stretch' as const, fps: 24,
  expect: { frames: 4, width: 64, height: 36, fps: 24 },
});

function jobFile(job: { home: string; id: string }, file: string): string { return path.join(job.home, 'jobs', job.id, file); }
function publishEditedArtifacts(job: { home: string; id: string }, edit: (doc: any) => void): void {
  const file = artifactsPath(job);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(doc);
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  const artifactsSha = sha(file);
  const eventsFile = jobFile(job, 'events.jsonl');
  const lines = fs.readFileSync(eventsFile, 'utf8').trimEnd().split('\n');
  const last = JSON.parse(lines.at(-1)!);
  last.execution.artifactsSha256 = artifactsSha;
  lines[lines.length - 1] = JSON.stringify(last);
  fs.writeFileSync(eventsFile, `${lines.join('\n')}\n`);
  const eventHash = crypto.createHash('sha256').update(lines.at(-1)!).digest('hex');
  const stateFile = jobFile(job, 'state.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  state.execution.artifactsSha256 = artifactsSha;
  state.lastEventHash = eventHash;
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);
}

async function assertFailureClean(job: { home: string; id: string }, parentDir: string, code: string, override: Record<string, unknown> = {}): Promise<void> {
  const input = { ...options(job, parentDir), ...override };
  await assert.rejects(importAgentFrames(input as any), (error: unknown) => error instanceof BridgeError && error.code === code);
  assert.equal(fs.existsSync(path.join(parentDir, input.projectId)), false, 'no project target is published');
  assert.deepEqual(fs.readdirSync(parentDir).filter(name => name.startsWith('.importing-')), [], 'no import staging folder remains');
}

function tempParent(prefix: string): string { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function clean(job: { home: string }, parentDir: string): void {
  fs.rmSync(job.home, { recursive: true, force: true });
  fs.rmSync(parentDir, { recursive: true, force: true });
}

test('imports a verified publication atomically into a valid project with copied hashes', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-project-');
  try {
    const result = await importAgentFrames(options(job, parentDir));
    assert.equal(result.frames, 4);
    assert.equal((await validateProject(result.projectDir, { templatesDir: path.join(ROOT, 'templates'), themesDir: path.join(ROOT, 'themes') })).ok, true);
    const project = JSON.parse(fs.readFileSync(path.join(result.projectDir, 'project.json'), 'utf8'));
    assert.equal(project.narration[0].text, 'Una secuencia de prueba.');
    assert.equal(project.assets.length, 4);
    for (let i = 0; i < 4; i += 1) assert.equal(sha(path.join(result.projectDir, 'assets/frames', `frame_${String(i + 1).padStart(4, '0')}.png`)), project.assets[i].sha256);
    assert.deepEqual(fs.readdirSync(parentDir), ['orbit-film']);
    await assert.rejects(importAgentFrames(options(job, parentDir)), (error: unknown) => error instanceof BridgeError && error.code === 'PROJECT_EXISTS');
  } finally { clean(job, parentDir); }
});

test('rejects a job whose state is not succeeded', async () => {
  const job = await newJob(false);
  const parentDir = tempParent('bridge-not-succeeded-');
  try { await assertFailureClean(job, parentDir, 'JOB_IDENTITY'); }
  finally { clean(job, parentDir); }
});

test('rejects succeeded state without an artifacts/result publication', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-no-publication-');
  try {
    fs.rmSync(path.join(job.home, 'jobs', job.id, 'artifacts', 'result'), { recursive: true, force: true });
    await assertFailureClean(job, parentDir, 'JOB_NOT_PUBLISHED');
  } finally { clean(job, parentDir); }
});

test('rejects wrong manifest template identity', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-template-');
  try {
    const file = jobFile(job, 'job.json');
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    record.manifest.scene.template = 'other-template';
    fs.writeFileSync(file, JSON.stringify(record));
    await assertFailureClean(job, parentDir, 'JOB_IDENTITY');
  } finally { clean(job, parentDir); }
});

test('rejects artifacts execution mismatch and artifacts byte tampering', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-artifacts-id-');
  try {
    publishEditedArtifacts(job, doc => { doc.executionId = 'other-execution'; });
    await assertFailureClean(job, parentDir, 'JOB_IDENTITY');
  } finally { clean(job, parentDir); }

  const tampered = await newJob(true);
  const otherParent = tempParent('bridge-artifacts-sha-');
  try {
    fs.appendFileSync(artifactsPath(tampered), ' ');
    await assertFailureClean(tampered, otherParent, 'SHA_MISMATCH');
  } finally { clean(tampered, otherParent); }
});

test('reports missing frames and count expectations as FRAMES_INCOMPLETE', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-missing-frame-');
  try {
    const frameFile = path.join(job.home, 'jobs', job.id, 'artifacts', 'result', 'frames', 'frame_0004.png');
    publishEditedArtifacts(job, doc => {
      doc.frames = doc.frames.filter((frame: any) => frame.n !== 4);
      doc.totals.frames = doc.frames.length;
      doc.totals.bytes = doc.frames.reduce((sum: number, frame: any) => sum + frame.bytes, 0);
    });
    fs.unlinkSync(frameFile);
    await assertFailureClean(job, parentDir, 'FRAMES_INCOMPLETE');
  } finally { clean(job, parentDir); }

  const countJob = await newJob(true);
  const countParent = tempParent('bridge-expect-count-');
  try { await assertFailureClean(countJob, countParent, 'FRAMES_INCOMPLETE', { expect: { frames: 3 } }); }
  finally { clean(countJob, countParent); }
});

test('rejects duplicate frame numbers and file paths', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-duplicate-n-');
  try {
    publishEditedArtifacts(job, doc => { doc.frames[1].n = doc.frames[0].n; });
    await assertFailureClean(job, parentDir, 'FRAMES_DUPLICATE');
  } finally { clean(job, parentDir); }

  const fileJob = await newJob(true);
  const fileParent = tempParent('bridge-duplicate-file-');
  try {
    publishEditedArtifacts(fileJob, doc => { doc.frames[1].file = doc.frames[0].file; });
    await assertFailureClean(fileJob, fileParent, 'FRAMES_DUPLICATE');
  } finally { clean(fileJob, fileParent); }
});

test('profile mismatch and invalid project id fail before creating staging directories', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-profile-');
  try {
    await assertFailureClean(job, parentDir, 'JOB_IDENTITY', { expect: { frames: 4, width: 128, height: 36, fps: 24 } });
    await assertFailureClean(job, parentDir, 'USAGE', { projectId: 'Orbit-Film' });
  } finally { clean(job, parentDir); }
});

test('simulated copy failure leaves no target project or importing folder', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-fault-');
  try {
    await assert.rejects(importAgentFrames({ ...options(job, parentDir), fault: () => { throw new Error('copy fault'); } }), /copy fault/);
    assert.deepEqual(fs.readdirSync(parentDir), []);
  } finally { clean(job, parentDir); }
});

test('CLI public entry returns exit codes 0, 1, and 2', async () => {
  const job = await newJob(true);
  const parentDir = tempParent('bridge-cli-');
  const priorHome = process.env.REEL_AGENT_HOME;
  process.env.REEL_AGENT_HOME = job.home;
  try {
    const common = ['import', '--job', job.id, '--parent', parentDir, '--id', 'cli-film', '--title', 'CLI film', '--narration', 'Prueba de la interfaz pública.', '--fit', 'stretch', '--fps', '24', '--json'];
    assert.equal(await bridgeMain(common), 0);
    assert.equal(fs.existsSync(path.join(parentDir, 'cli-film', 'project.json')), true);
    assert.equal(await bridgeMain(['import', '--job', 'missing-job', '--parent', parentDir, '--id', 'failed-film', '--title', 'x', '--narration', 'x', '--fit', 'fps', '--fps', '24', '--json']), 1);
    assert.equal(await bridgeMain([]), 2);
    assert.equal(fs.existsSync(path.join(parentDir, 'failed-film')), false);
    assert.deepEqual(fs.readdirSync(parentDir).filter(name => name.startsWith('.importing-')), []);
  } finally {
    if (priorHome === undefined) delete process.env.REEL_AGENT_HOME;
    else process.env.REEL_AGENT_HOME = priorHome;
    clean(job, parentDir);
  }
});
