import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../../contracts/registry.js';
import { AgentError } from '../errors.js';
import { renameDirWithRetry, writeFileAtomic } from '../store/atomic.js';
import { assertInside, assertNoLinks } from '../store/fsguard.js';
import { verifyFrames, type FrameRecord } from './attempt.js';
import type { PngProfile } from './png.js';

export interface PublicationAttempt {
  contract: 'reel.agentattempt/v1';
  jobId: string;
  attempt: number;
  executionId: string;
  identity: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PublicationOptions {
  jobDir: string;
  attemptDir: string;
  attempt: PublicationAttempt;
  identity: Record<string, unknown>;
  executionId: string;
  profile: PngProfile;
  frames: number[];
}

interface PublishedFrame extends FrameRecord {
  file: string;
}
interface ArtifactsDocument {
  contract: 'reel.agentartifacts/v1';
  jobId: string;
  executionId: string;
  attempt: number;
  identity: Record<string, unknown>;
  frames: PublishedFrame[];
  totals: { frames: number; bytes: number };
  createdAt: string;
}

export type PublicationStatus = 'none' | 'staged' | 'published' | 'conflict' | 'corrupt';
export interface PublicationInspection {
  status: PublicationStatus;
  detail?: string;
  artifactsSha256?: string;
}

function guarded(root: string, target: string): string {
  assertInside(root, target);
  assertNoLinks(root, target);
  return target;
}

function artifactsPath(dir: string): string {
  return path.join(dir, 'artifacts.json');
}

function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function readAndVerify(dir: string, executionId?: string): { doc: ArtifactsDocument; sha: string } | null {
  const file = guarded(dir, artifactsPath(dir));
  if (!fs.existsSync(file)) return null;
  let doc: ArtifactsDocument;
  try { doc = JSON.parse(fs.readFileSync(file, 'utf8')) as ArtifactsDocument; }
  catch { return null; }
  if (!validateDocument(doc, 'agentartifacts', 'artifacts.json').ok) return null;
  if (executionId && doc.executionId !== executionId) return null;
  const expectedRoot = ['artifacts.json', 'frames'].sort();
  if (fs.readdirSync(dir).sort().join('\u0000') !== expectedRoot.join('\u0000')) return null;
  const expectedFrames = doc.frames.map(frame => path.basename(frame.file)).sort();
  const frameDir = guarded(dir, path.join(dir, 'frames'));
  if (!fs.statSync(frameDir).isDirectory() || fs.readdirSync(frameDir).sort().join('\u0000') !== expectedFrames.join('\u0000')) return null;
  for (const frame of doc.frames) {
    const frameFile = guarded(dir, path.join(dir, frame.file));
    if (!fs.existsSync(frameFile)) return null;
    const data = fs.readFileSync(frameFile);
    if (data.length !== frame.bytes || crypto.createHash('sha256').update(data).digest('hex') !== frame.sha256) return null;
  }
  return { doc, sha: sha256(file) };
}

export function inspectPublication(jobDir: string, expectedExecutionId: string): PublicationInspection {
  const artifacts = guarded(jobDir, path.join(jobDir, 'artifacts'));
  const staging = guarded(jobDir, path.join(artifacts, `.publish-${expectedExecutionId}`));
  const result = guarded(jobDir, path.join(artifacts, 'result'));
  if (fs.existsSync(result)) {
    const publication = readAndVerify(result);
    if (!publication) return { status: 'corrupt', detail: 'result has invalid artifacts.json or frame hash' };
    if (publication.doc.executionId !== expectedExecutionId) return { status: 'conflict', detail: 'result belongs to another execution' };
    return { status: 'published', artifactsSha256: publication.sha };
  }
  if (fs.existsSync(staging)) {
    const publication = readAndVerify(staging, expectedExecutionId);
    return publication
      ? { status: 'staged', artifactsSha256: publication.sha }
      : { status: 'corrupt', detail: 'staged publication is invalid' };
  }
  return { status: 'none' };
}

export function publish(options: PublicationOptions): { artifactsSha256: string } {
  const { jobDir, attemptDir: dir, attempt, identity, executionId, profile, frames } = options;
  guarded(jobDir, dir);
  if (attempt.executionId !== executionId) throw new AgentError('INTEGRITY_FAILED', 'attempt executionId does not match publication');
  const verified = verifyFrames(dir, frames, profile);
  if (verified.missing.length || verified.corrupt.length || verified.mismatched.length || verified.ok.length !== frames.length) {
    throw new AgentError('FRAMES_INVALID', 'expected frames are missing, corrupt, or mismatched');
  }
  const frameDocs: PublishedFrame[] = [];
  for (const n of frames) {
    const file = path.join(dir, 'frames', `frame_${String(n).padStart(4, '0')}.png`);
    guarded(dir, file);
    const data = fs.readFileSync(file);
    const record = { n, file: `frames/frame_${String(n).padStart(4, '0')}.png`, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length };
    frameDocs.push(record);
  }
  const document: ArtifactsDocument = {
    contract: 'reel.agentartifacts/v1', jobId: attempt.jobId, executionId, attempt: attempt.attempt,
    identity, frames: frameDocs, totals: { frames: frameDocs.length, bytes: frameDocs.reduce((sum, frame) => sum + frame.bytes, 0) }, createdAt: new Date().toISOString(),
  };
  if (!validateDocument(document, 'agentartifacts', 'artifacts.json').ok) throw new AgentError('INTEGRITY_FAILED', 'publication artifacts are invalid');
  const artifacts = guarded(jobDir, path.join(jobDir, 'artifacts'));
  fs.mkdirSync(artifacts, { recursive: true });
  const target = path.join(artifacts, 'result');
  const staging = path.join(artifacts, `.publish-${executionId}`);
  guarded(jobDir, target);
  guarded(jobDir, staging);
  if (fs.existsSync(target)) throw new AgentError('PUBLISH_CONFLICT', 'artifacts/result already exists');
  if (fs.existsSync(staging)) throw new AgentError('PUBLISH_CONFLICT', 'publication staging folder already exists');
  const manifest = artifactsPath(dir);
  guarded(dir, manifest);
  writeFileAtomic(manifest, `${JSON.stringify(document, null, 2)}\n`);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'frames' || entry.name === 'artifacts.json') continue;
    const extra = guarded(dir, path.join(dir, entry.name));
    fs.rmSync(extra, { recursive: true, force: true });
  }
  renameDirWithRetry(dir, staging);
  if (fs.existsSync(target)) throw new AgentError('PUBLISH_CONFLICT', 'artifacts/result already exists');
  renameDirWithRetry(staging, target);
  const published = readAndVerify(target, executionId);
  if (!published) throw new AgentError('INTEGRITY_FAILED', 'published artifacts failed verification');
  return { artifactsSha256: published.sha };
}

export function completePublication(jobDir: string, executionId: string): { artifactsSha256: string } {
  const inspection = inspectPublication(jobDir, executionId);
  if (inspection.status === 'published' && inspection.artifactsSha256) return { artifactsSha256: inspection.artifactsSha256 };
  if (inspection.status !== 'staged') {
    if (inspection.status === 'conflict') throw new AgentError('PUBLISH_CONFLICT', inspection.detail ?? 'publication conflict');
    throw new AgentError('INTEGRITY_FAILED', inspection.detail ?? `cannot complete publication from ${inspection.status}`);
  }
  const artifacts = guarded(jobDir, path.join(jobDir, 'artifacts'));
  const staging = guarded(jobDir, path.join(artifacts, `.publish-${executionId}`));
  const result = guarded(jobDir, path.join(artifacts, 'result'));
  const verified = readAndVerify(staging, executionId);
  if (!verified) throw new AgentError('INTEGRITY_FAILED', 'staged publication failed verification');
  if (fs.existsSync(result)) throw new AgentError('PUBLISH_CONFLICT', 'artifacts/result already exists');
  renameDirWithRetry(staging, result);
  const published = readAndVerify(result, executionId);
  if (!published) throw new AgentError('INTEGRITY_FAILED', 'published artifacts failed verification');
  return { artifactsSha256: published.sha };
}

export function removeLeftovers(jobDir: string, executionId: string): void {
  const staging = guarded(jobDir, path.join(jobDir, 'artifacts', `.publish-${executionId}`));
  if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
  const work = guarded(jobDir, path.join(jobDir, 'work'));
  if (!fs.existsSync(work)) return;
  for (const entry of fs.readdirSync(work, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^attempt-\d+$/.test(entry.name)) continue;
    const dir = guarded(jobDir, path.join(work, entry.name));
    const attemptFile = guarded(dir, path.join(dir, 'attempt.json'));
    if (!fs.existsSync(attemptFile)) continue;
    try {
      const attempt = JSON.parse(fs.readFileSync(attemptFile, 'utf8')) as { executionId?: string };
      if (attempt.executionId === executionId) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* malformed attempts are preserved */ }
  }
}
