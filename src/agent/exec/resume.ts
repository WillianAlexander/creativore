import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from '../config.js';
import { AgentError } from '../errors.js';
import { canonicalSha256 } from '../store/canonical.js';
import { loadCachedCapabilities } from '../capabilities.js';
import { detectHardware } from '../hardware/detect.js';
import { diagnoseBlender } from '../blender/diagnose.js';
import { fingerprint } from '../capabilities.js';
import { TEMPLATE_REGISTRY } from '../templates.js';
import { JobStore } from '../jobs/store.js';
import { readFrameRecords, verifyFrames } from './attempt.js';
import { inspectPublication } from './publish.js';
import type { PngProfile } from './png.js';

export interface ResumeOptions { repoRoot: string; home: string; config: AgentConfig; /** Test-only override for injected fake capability fixtures. */ currentFingerprint?: string }
export interface ResumePlan { compatible: boolean; reusableFrames: number[]; publication: 'none' | 'staged' | 'published' }

export async function resumeJob(options: ResumeOptions, id: string): Promise<{ state: string; plan: ResumePlan }> {
  const store = new JobStore({ home: options.home, lockWaitMs: options.config.coordinator?.lockWaitMs ?? 5000 });
  const view = await store.read(id);
  const state = view.state!;
  if (state.state !== 'interrupted') throw new AgentError('NOT_RESUMABLE', `job state is ${state.state}; only interrupted jobs can be resumed`);
  const dir = path.join(options.home, 'jobs', id);
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
  const manifest = record.manifest as Record<string, any>;
  const attemptNo = Number(state.execution?.attempt ?? latestAttempt(dir));
  const attemptPath = path.join(dir, 'logs', `attempt-${attemptNo}.json`);
  const previous = JSON.parse(fs.readFileSync(attemptPath, 'utf8'));
  const diagnosis = await diagnoseBlender(options.config, { repoRoot: options.repoRoot, env: process.env, platform: process.platform, verify: false, workDir: path.join(dir, 'work') });
  const hardware = await detectHardware({ homeForDisk: options.home });
  const fp = options.currentFingerprint ?? fingerprint(hardware, diagnosis.blender);
  const cached = loadCachedCapabilities(options.home, fp);
  const blenderHash = cached?.doc.blender.hash && /^[0-9a-f]{64}$/i.test(cached.doc.blender.hash)
    ? cached.doc.blender.hash.toLowerCase()
    : diagnosis.blender.path ? await hashFile(diagnosis.blender.path) : '';
  const blenderVersion = cached?.doc.blender.version ?? diagnosis.blender.version ?? '';
  const identity = { manifestSha256: canonicalSha256(manifest), template: { id: manifest.scene.template, version: manifest.scene.version, sha256: TEMPLATE_REGISTRY[manifest.scene.template as keyof typeof TEMPLATE_REGISTRY].sha256 }, blender: { version: blenderVersion, hash: blenderHash }, backend: 'CPU', profile: manifest.profile, ext: manifest.ext };
  const compatible = JSON.stringify(previous.identity) === JSON.stringify(identity);
  const work = path.join(dir, 'work', `attempt-${attemptNo}`);
  const expected = Array.from({ length: manifest.profile.frames.end - manifest.profile.frames.start + 1 }, (_v, i) => manifest.profile.frames.start + i);
  const verification = verifyFrames(work, expected, manifest.profile as PngProfile);
  const reusableFrames = compatible ? verification.ok : [];
  let publication: ResumePlan['publication'] = 'none';
  const executionId = String(previous.executionId);
  if (compatible && previous.identity && executionId) {
    const inspection = inspectPublication(dir, executionId);
    if (inspection.status === 'staged' || inspection.status === 'published') publication = inspection.status;
  }
  const plan: ResumePlan = { compatible, reusableFrames, publication };
  const planFile = path.join(dir, 'logs', `resume-${attemptNo}.json`);
  fs.writeFileSync(planFile, `${JSON.stringify({ contract: 'reel.agentresume/v1', attempt: attemptNo, executionId, identity, ...plan, createdAt: new Date().toISOString() }, null, 2)}\n`);
  const reason = compatible ? `resume compatible; reusable frames=${reusableFrames.length}; publication=${publication}` : 'resume identity incompatible; starting fresh without frame reuse';
  const resumed = await store.transition(id, 'ready', { expectedRevision: state.revision, actor: 'resume', source: 'local-cli', reason, requestId: null });
  return { state: resumed.state, plan };
}

export function latestAttempt(dir: string): number {
  return fs.readdirSync(path.join(dir, 'logs')).map(name => /^attempt-(\d+)\.json$/.exec(name)).filter(Boolean).reduce((max, match) => Math.max(max, Number(match![1])), 0);
}

async function hashFile(file: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
