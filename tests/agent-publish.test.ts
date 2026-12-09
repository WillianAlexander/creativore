import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { attemptDir, readFrameRecords, recordFrame, verifyFrames, writeAttempt, writeProgress } from '../src/agent/exec/attempt.js';
import { completePublication, inspectPublication, publish, removeLeftovers } from '../src/agent/exec/publish.js';
import { AgentError } from '../src/agent/errors.js';
import { renameDirWithRetry } from '../src/agent/store/atomic.js';
import { writePng } from './helpers/agent-png.js';
import { validateDocument } from '../src/contracts/registry.js';

const profile = { width: 2, height: 2 };
const identity = {
  manifestSha256: 'a'.repeat(64), template: { id: 'reference-orbit', version: 1, sha256: 'b'.repeat(64) },
  blender: { version: '4.5.0', hash: 'c'.repeat(64) }, backend: 'CPU', profile, ext: { engine: 'cycles' },
};
function fileHashes(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (current: string, prefix = ''): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const relative = path.join(prefix, entry.name);
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full, relative);
      else files.set(relative, crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
    }
  };
  visit(dir);
  return files;
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-publish-'));
  const jobDir = path.join(root, 'jobs', 'job-one');
  const dir = attemptDir(jobDir, 1);
  fs.mkdirSync(path.join(dir, 'frames'), { recursive: true });
  const bytes = writePng(path.join(dir, 'frames', 'frame_0001.png'), 2, 2);
  recordFrame(dir, 1, { sha256: crypto.createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
  const attempt = { contract: 'reel.agentattempt/v1' as const, jobId: 'job-one', attempt: 1, executionId: 'exec-one', leaseId: 'lease-one', identity, startedAt: new Date().toISOString(), endedAt: null, outcome: 'running' as const, exitCode: null, error: null, reusedFrames: [], renderedFrames: [1] };
  return { root, jobDir, dir, attempt };
}

test('frame records append, last valid record wins, malformed lines are reported, and verification classifies disk files', () => {
  const { root, dir } = setup();
  try {
    fs.appendFileSync(path.join(dir, 'frames.jsonl'), '{bad line}\n');
    writePng(path.join(dir, 'frames', 'frame_0003.png'), 2, 2, 7);
    const checked = verifyFrames(dir, [1, 2, 3], profile);
    assert.deepEqual(checked.ok, [1]);
    assert.deepEqual(checked.missing, [2]);
    assert.equal(checked.corrupt.length, 0);
    const records = readFrameRecords(dir);
    assert.equal(records.malformed.length, 1);
    assert.equal(records.records.get(1)?.n, 1);
    const changed = fs.readFileSync(path.join(dir, 'frames', 'frame_0003.png'));
    assert.equal(changed.length > 0, true);
    assert.deepEqual(verifyFrames(dir, [3], profile).mismatched, [{ n: 3 }]);
    fs.writeFileSync(path.join(dir, 'frames', 'frame_0004.png'), 'broken');
    assert.equal(verifyFrames(dir, [4], profile).corrupt.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('publication publishes verified frames and is idempotently inspectable', () => {
  const { root, jobDir, dir, attempt } = setup();
  try {
    const result = publish({ jobDir, attemptDir: dir, attempt, identity, executionId: attempt.executionId, profile, frames: [1] });
    const folder = path.join(jobDir, 'artifacts', 'result');
    assert.deepEqual(fs.readdirSync(folder).sort(), ['artifacts.json', 'frames']);
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'published');
    assert.equal(result.artifactsSha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(folder, 'artifacts.json'))).digest('hex'));
    assert.deepEqual(completePublication(jobDir, attempt.executionId), result);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('missing frames are refused before moving attempt and existing results conflict without mutation', () => {
  const { root, jobDir, dir, attempt } = setup();
  try {
    assert.throws(() => publish({ jobDir, attemptDir: dir, attempt, identity, executionId: attempt.executionId, profile, frames: [1, 2] }), (error: unknown) => error instanceof AgentError && error.code === 'FRAMES_INVALID');
    assert.equal(fs.existsSync(dir), true);
    const result = path.join(jobDir, 'artifacts', 'result');
    fs.mkdirSync(result, { recursive: true });
    fs.mkdirSync(path.join(result, 'nested'));
    fs.writeFileSync(path.join(result, 'sentinel'), 'untouched');
    fs.writeFileSync(path.join(result, 'nested', 'value'), 'also untouched');
    const resultBefore = fileHashes(result);
    const attemptBefore = fileHashes(dir);
    assert.throws(() => publish({ jobDir, attemptDir: dir, attempt, identity, executionId: attempt.executionId, profile, frames: [1] }), (error: unknown) => error instanceof AgentError && error.code === 'PUBLISH_CONFLICT');
    assert.deepEqual(fileHashes(result), resultBefore);
    assert.deepEqual(fileHashes(dir), attemptBefore);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function createArtifactsDocument(dir: string, attempt: ReturnType<typeof setup>['attempt']) {
  const frame = path.join(dir, 'frames', 'frame_0001.png');
  const bytes = fs.readFileSync(frame);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  return { contract: 'reel.agentartifacts/v1', jobId: attempt.jobId, executionId: attempt.executionId, attempt: 1, identity, frames: [{ n: 1, file: 'frames/frame_0001.png', sha256: sha, bytes: bytes.length }], totals: { frames: 1, bytes: bytes.length }, createdAt: new Date().toISOString() };
}

function stageAttempt(jobDir: string, dir: string, attempt: ReturnType<typeof setup>['attempt']): string {
  const artifacts = path.join(jobDir, 'artifacts');
  fs.mkdirSync(artifacts, { recursive: true });
  const doc = createArtifactsDocument(dir, attempt);
  fs.writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify(doc));
  fs.unlinkSync(path.join(dir, 'frames.jsonl'));
  const staging = path.join(artifacts, `.publish-${attempt.executionId}`);
  renameDirWithRetry(dir, staging);
  return staging;
}

test('interruption after step 2 leaves artifacts in work and reports none', () => {
  const { root, jobDir, dir, attempt } = setup();
  try {
    fs.mkdirSync(path.join(jobDir, 'artifacts'), { recursive: true });
    const doc = createArtifactsDocument(dir, attempt);
    fs.writeFileSync(path.join(dir, 'artifacts.json'), JSON.stringify(doc));
    assert.equal(validateDocument(JSON.parse(fs.readFileSync(path.join(dir, 'artifacts.json'), 'utf8')), 'agentartifacts', 'artifacts.json').ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'artifacts.json')), true);
    assert.deepEqual(fs.readdirSync(path.join(jobDir, 'artifacts')), []);
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'none');
    assert.equal(fs.existsSync(path.join(jobDir, 'artifacts', 'result')), false);
    assert.equal(fs.existsSync(dir), true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('interruption after step 3 resumes staged publication and removes staging', () => {
  const { root, jobDir, dir, attempt } = setup();
  try {
    const staging = stageAttempt(jobDir, dir, attempt);
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'staged');
    assert.equal(fs.existsSync(path.join(jobDir, 'artifacts', 'result')), false);
    completePublication(jobDir, attempt.executionId);
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'published');
    assert.equal(fs.existsSync(staging), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('corrupt staged frames are refused without changing staging bytes', () => {
  const { root, jobDir, dir, attempt } = setup();
  try {
    const staging = stageAttempt(jobDir, dir, attempt);
    fs.writeFileSync(path.join(staging, 'frames', 'frame_0001.png'), 'tampered');
    const before = fileHashes(staging);
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'corrupt');
    assert.throws(() => completePublication(jobDir, attempt.executionId));
    assert.deepEqual(fileHashes(staging), before);
    assert.equal(fs.existsSync(path.join(jobDir, 'artifacts', 'result')), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('interruption after step 4 is published; a tampered published frame is corrupt', () => {
  const { root, jobDir, dir, attempt } = setup();
  try {
    publish({ jobDir, attemptDir: dir, attempt, identity, executionId: attempt.executionId, profile, frames: [1] });
    const result = path.join(jobDir, 'artifacts', 'result');
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'published');
    fs.writeFileSync(path.join(result, 'frames', 'frame_0001.png'), 'tampered');
    assert.equal(inspectPublication(jobDir, attempt.executionId).status, 'corrupt');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('leftover cleanup preserves logs', () => {
  const { root, jobDir, attempt } = setup();
  try {
    const logDir = path.join(jobDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'blender.log'), 'keep');
    removeLeftovers(jobDir, attempt.executionId);
    assert.equal(fs.readFileSync(path.join(logDir, 'blender.log'), 'utf8'), 'keep');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('progress and attempt documents are atomically written and invalid documents do not alter files', () => {
  const { root, dir, attempt } = setup();
  try {
    const now = new Date().toISOString();
    const progress = { contract: 'reel.agentprogress/v1', jobId: attempt.jobId, attempt: 1, leaseId: attempt.leaseId, executionId: attempt.executionId, currentFrame: 1, totalFrames: 1, completedFrames: 1, lastFrameAt: now, updatedAt: now };
    writeProgress(dir, progress);
    writeAttempt(dir, attempt);
    const progressFile = path.join(dir, 'progress.json');
    const attemptFile = path.join(dir, 'attempt.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(progressFile, 'utf8')), progress);
    assert.deepEqual(JSON.parse(fs.readFileSync(attemptFile, 'utf8')), attempt);
    assert.equal(validateDocument(JSON.parse(fs.readFileSync(progressFile, 'utf8')), 'agentprogress', 'progress.json').ok, true);
    assert.equal(validateDocument(JSON.parse(fs.readFileSync(attemptFile, 'utf8')), 'agentattempt', 'attempt.json').ok, true);
    const beforeProgress = fs.readFileSync(progressFile);
    const beforeAttempt = fs.readFileSync(attemptFile);
    assert.throws(() => writeProgress(dir, { ...progress, completedFrames: -1 }));
    assert.throws(() => writeAttempt(dir, { ...attempt, executionId: '' }));
    assert.deepEqual(fs.readFileSync(progressFile), beforeProgress);
    assert.deepEqual(fs.readFileSync(attemptFile), beforeAttempt);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('symlinks and junctions in work or artifacts paths fail closed', () => {
  const { root, jobDir, dir, attempt } = setup();
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'sentinel'), 'unchanged');
  const outsideBefore = fileHashes(outside);
  try {
    const frames = path.join(dir, 'frames');
    fs.rmSync(frames, { recursive: true, force: true });
    fs.symlinkSync(outside, frames, linkType);
    assert.throws(() => verifyFrames(dir, [1], profile), (error: unknown) => error instanceof AgentError && error.code === 'PATH_UNSAFE');
    assert.deepEqual(fileHashes(outside), outsideBefore);
    fs.rmSync(frames, { recursive: true, force: true });
    fs.mkdirSync(frames);

    const artifacts = path.join(jobDir, 'artifacts');
    fs.mkdirSync(artifacts, { recursive: true });
    const result = path.join(artifacts, 'result');
    fs.symlinkSync(outside, result, linkType);
    assert.throws(() => inspectPublication(jobDir, attempt.executionId), (error: unknown) => error instanceof AgentError && error.code === 'PATH_UNSAFE');
    assert.deepEqual(fileHashes(outside), outsideBefore);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
