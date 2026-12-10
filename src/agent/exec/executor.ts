import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildCapabilities, fingerprint, loadCachedCapabilities } from '../capabilities.js';
import { detectHardware } from '../hardware/detect.js';
import { diagnoseBlender } from '../blender/diagnose.js';
import { blenderEnv, locateBlender } from '../blender/locate.js';
import type { AgentConfig } from '../config.js';
import { AgentError } from '../errors.js';
import { templateStatus, TEMPLATE_REGISTRY } from '../templates.js';
import { JobStore, type JobState } from '../jobs/store.js';
import { runProcess } from '../../process/runner.js';
import { acquireLease, recordChild, releaseLease } from './lease.js';
import { attemptDir, recordFrame, writeAttempt, writeProgress } from './attempt.js';
import { validatePng } from './png.js';
import { completePublication, inspectPublication, publish, removeLeftovers } from './publish.js';
import { readFrameRecords, verifyFrames } from './attempt.js';
import { processStartOf } from './procinfo.js';
import { checkBackend } from './backend.js';
import { validateDocument } from '../../contracts/registry.js';
import { writeFileAtomic } from '../store/atomic.js';

export interface ExecutorOptions {
  repoRoot: string;
  home: string;
  config: AgentConfig;
  identity?: ConstructorParameters<typeof JobStore>[0]['identity'];
  blender?: { command: string; argsPrefix: string[] };
  faults?: { currentFingerprint?: string; afterTerminalWrite?: () => void; afterRead?: () => void | Promise<void> };
}
export type RunOutcome = { outcome: 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'not-runnable' | 'idle'; jobId?: string; reason?: string };

function errorCode(error: unknown, fallback: string): string {
  return error instanceof AgentError ? error.code : fallback;
}
function framesOf(manifest: Record<string, any>): number[] {
  const range = manifest.profile.frames;
  return Array.from({ length: range.end - range.start + 1 }, (_value, index) => range.start + index);
}
async function sha256(file: string): Promise<string> {
  const digest = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

export class Executor {
  private readonly root: string;
  private readonly home: string;
  private readonly config: AgentConfig;
  private readonly store: JobStore;
  private readonly blender?: ExecutorOptions['blender'];
  private readonly faults: ExecutorOptions['faults'];
  constructor(options: ExecutorOptions) {
    this.root = path.resolve(options.repoRoot);
    this.home = path.resolve(options.home);
    this.config = options.config;
    this.store = new JobStore({ home: this.home, lockWaitMs: options.config.coordinator?.lockWaitMs ?? 5000, identity: options.identity });
    this.blender = options.blender;
    this.faults = options.faults;
  }

  async runOnce(options: { jobId?: string; signal?: AbortSignal } = {}): Promise<RunOutcome> {
    const listed = await this.store.list();
    const candidate = options.jobId
      ? listed.states.find(state => state.id === options.jobId)
      : listed.states.find(state => state.state === 'ready');
    if (!candidate) return options.jobId ? { outcome: 'not-runnable', jobId: options.jobId, reason: 'job is not ready' } : { outcome: 'idle' };
    if (candidate.state !== 'ready') return { outcome: 'not-runnable', jobId: candidate.id, reason: `job state is ${candidate.state}` };

    const dir = path.join(this.home, 'jobs', candidate.id);
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8'));
    const manifest = record.manifest as Record<string, any>;
    let facts: { version: string; hash: string } | null = null;
    let currentFingerprint = this.faults?.currentFingerprint;
    if (!currentFingerprint) {
      const diagnosis = await diagnoseBlender(this.config, { repoRoot: this.root, env: process.env, platform: process.platform, verify: false, workDir: path.join(dir, 'work') });
      const hardware = await detectHardware({ homeForDisk: this.home });
      currentFingerprint = fingerprint(hardware, diagnosis.blender);
      const blenderHash = diagnosis.blender.hash && /^[0-9a-f]{64}$/i.test(diagnosis.blender.hash)
        ? diagnosis.blender.hash.toLowerCase()
        : diagnosis.blender.path
          ? await sha256(diagnosis.blender.path)
          : '';
      facts = { version: diagnosis.blender.version ?? '', hash: blenderHash };
    }
    const backend = checkBackend({ manifest, home: this.home, currentFingerprint, config: this.config, repoRoot: this.root });
    if (!backend.ok) return { outcome: 'not-runnable', jobId: candidate.id, reason: `${backend.code}: ${backend.reason}` };
    facts ??= backend.blender;

    const cached = loadCachedCapabilities(this.home, currentFingerprint);
    const template = TEMPLATE_REGISTRY[manifest.scene.template as keyof typeof TEMPLATE_REGISTRY];
    const executionId = crypto.randomUUID();
    const attempt = Number(candidate.execution?.attempt ?? this.readLastAttempt(dir)) + 1;
    const startedAt = new Date().toISOString();
    let lease;
    try { lease = acquireLease(dir, { jobId: candidate.id, attempt, startRevision: candidate.revision, executionId }); }
    catch (error) { if (error instanceof AgentError && error.code === 'LEASE_HELD') throw error; throw error; }
    const execution = { leaseId: lease.leaseId, executionId, attempt, startedAt, artifactsSha256: null };
    let running: JobState;
    try {
      await this.faults?.afterRead?.();
      running = await this.store.transition(candidate.id, 'running', { expectedRevision: candidate.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution });
    } catch (error) {
      releaseLease(dir, lease.leaseId);
      return { outcome: 'not-runnable', jobId: candidate.id, reason: `${errorCode(error, 'REVISION_CONFLICT')}: ${(error as Error).message}` };
    }

    const workDir = attemptDir(dir, attempt);
    fs.mkdirSync(path.join(workDir, 'frames'), { recursive: true });
    const identity = { manifestSha256: record.manifestSha256, template: { id: manifest.scene.template, version: manifest.scene.version, sha256: template.sha256 }, blender: facts, backend: 'CPU', profile: manifest.profile, ext: manifest.ext };
    const attemptDoc: Record<string, any> = { contract: 'reel.agentattempt/v1', jobId: candidate.id, attempt, executionId, leaseId: lease.leaseId, identity, startedAt, endedAt: null, outcome: 'running', exitCode: null, error: null, reusedFrames: [], renderedFrames: [] };
    const attemptLog = path.join(dir, 'logs', `attempt-${attempt}.json`);
    writeAttempt(workDir, attemptDoc);
    fs.writeFileSync(attemptLog, `${JSON.stringify(attemptDoc, null, 2)}\n`);
    const frames = framesOf(manifest);
    const previousPlanFile = path.join(dir, 'logs', `resume-${attempt - 1}.json`);
    let resumePlan: any = null;
    if (fs.existsSync(previousPlanFile)) {
      try { resumePlan = JSON.parse(fs.readFileSync(previousPlanFile, 'utf8')); } catch { resumePlan = null; }
    }
    const previousWork = path.join(dir, 'work', `attempt-${attempt - 1}`);
    if (resumePlan?.compatible && JSON.stringify(resumePlan.identity) === JSON.stringify(identity)) {
      const requested = Array.isArray(resumePlan.reusableFrames) ? resumePlan.reusableFrames.filter((n: unknown) => frames.includes(Number(n))).map(Number) : [];
      const verified = verifyFrames(previousWork, requested, manifest.profile);
      const sourceRecords = readFrameRecords(previousWork).records;
      for (const n of verified.ok) {
        const source = path.join(previousWork, 'frames', `frame_${String(n).padStart(4, '0')}.png`);
        const check = validatePng(source, manifest.profile);
        if (!check.ok || check.sha256 !== sourceRecords.get(n)?.sha256) continue;
        const target = path.join(workDir, 'frames', `frame_${String(n).padStart(4, '0')}.png`);
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        recordFrame(workDir, n, { sha256: check.sha256, bytes: check.bytes });
        attemptDoc.reusedFrames.push(n);
      }
    }
    const pendingFrames = frames.filter(n => !attemptDoc.reusedFrames.includes(n));
    let completed = attemptDoc.reusedFrames.length;
    const runFile = path.join(workDir, `run-${executionId}.json`);
    const sceneFile = path.join(this.root, template.script);
    const runDoc = { schema: 'reel.exp.blender/v1', profile: manifest.profile, ext: { blender: { engine: 'cycles', samples: manifest.ext.blender.samples, denoise: manifest.ext.blender.denoise, seed: manifest.ext.blender.seed, threads: this.config.executor.threads } }, frames: pendingFrames, outDir: path.join(workDir, 'frames'), executionId };
    fs.writeFileSync(runFile, `${JSON.stringify(runDoc, null, 2)}\n`);
    if (resumePlan?.compatible && JSON.stringify(resumePlan.identity) === JSON.stringify(identity) && (resumePlan.publication === 'staged' || resumePlan.publication === 'published')) {
      const publication = inspectPublication(dir, resumePlan.executionId);
      if (publication.status === resumePlan.publication) {
        completePublication(dir, resumePlan.executionId);
        const artifactsFile = path.join(dir, 'artifacts', 'result', 'artifacts.json');
        const artifactsDoc = JSON.parse(fs.readFileSync(artifactsFile, 'utf8')) as Record<string, any>;
        artifactsDoc.executionId = executionId;
        artifactsDoc.attempt = attempt;
        artifactsDoc.identity = identity;
        if (!validateDocument(artifactsDoc, 'agentartifacts', artifactsFile).ok) throw new AgentError('INTEGRITY_FAILED', 'resumed publication artifacts are invalid');
        writeFileAtomic(artifactsFile, `${JSON.stringify(artifactsDoc, null, 2)}\n`);
        const completedPublication = inspectPublication(dir, executionId);
        if (completedPublication.status !== 'published' || !completedPublication.artifactsSha256) throw new AgentError('INTEGRITY_FAILED', 'resumed publication failed verification');
        attemptDoc.outcome = 'succeeded'; attemptDoc.endedAt = new Date().toISOString(); attemptDoc.exitCode = 0;
        fs.writeFileSync(attemptLog, `${JSON.stringify(attemptDoc, null, 2)}\n`);
        await this.store.transition(candidate.id, 'succeeded', { expectedRevision: running.revision, actor: 'executor', source: 'local-cli', reason: 'resumed verified publication', requestId: null, execution: { ...execution, artifactsSha256: completedPublication.artifactsSha256 } });
        releaseLease(dir, lease.leaseId);
        return { outcome: 'succeeded', jobId: candidate.id, reason: 'resumed verified publication' };
      }
    }
    const currentTemplate = templateStatus(manifest.scene.template, manifest.scene.version, this.root);
    if (currentTemplate.status !== 'available') return this.finish(dir, candidate, running, lease, attemptDoc, attemptLog, workDir, 'failed', 'BACKEND_UNAVAILABLE', currentTemplate.detail);

    const command = this.blender?.command ?? locateBlender(this.config, { repoRoot: this.root, env: process.env, platform: process.platform })?.path ?? '';
    const prefix = this.blender?.argsPrefix ?? [];
    const args = [...prefix, '-b', '--factory-startup', '-noaudio', '--python-exit-code', '3', '--python', sceneFile, '--', '--config', runFile, '--reel-execution', executionId];
    const abort = new AbortController();
    let terminal: 'failed' | 'cancelled' | 'interrupted' = 'failed';
    let failure: string | null = null;
    let lastFrameAt = Date.now();
    let done = false;
    let frameError: string | null = null;
    const logFile = path.join(dir, 'logs', `blender-${attempt}.log`);
    const log = (stream: string, line: string): void => { fs.appendFileSync(logFile, `[${stream}] ${line}\n`); };
    let pending = Promise.resolve();
    let childRecorded = Promise.resolve();
    const poll = setInterval(() => {
      if (!done && Date.now() - lastFrameAt > this.config.executor.stallSec * 1000) { failure = 'RENDER_STALLED'; abort.abort(); }
      if (!done && Date.now() - Number(new Date(startedAt)) > manifest.limits.timeoutSec * 1000) { failure = 'RENDER_TIMEOUT'; abort.abort(); }
      if (!done && fs.existsSync(path.join(dir, 'state.json'))) {
        try { if ((JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as JobState).state === 'cancelling') abort.abort(); } catch { /* state is atomically replaced */ }
      }
    }, Math.max(10, this.config.executor.pollMs));
    try {
      const result = await runProcess(command, args, {
        cwd: this.root, extraEnv: blenderEnv(this.root), timeoutMs: manifest.limits.timeoutSec * 1000,
        signal: options.signal ? combineSignals(options.signal, abort.signal) : abort.signal,
        onSpawn: pid => { childRecorded = processStartOf(pid).then(processStart => { recordChild(dir, lease, { pid, processStart, marker: `--reel-execution ${executionId}` }); }); },
        onLine: (stream, line) => {
          log(stream, line);
          if (line.startsWith('REEL_DONE ')) done = true;
          const match = /^REEL_FRAME (\d+) (\d+)$/.exec(line);
          if (!match) return;
          const n = Number(match[1]);
          pending = pending.then(() => {
            const file = path.join(workDir, 'frames', `frame_${String(n).padStart(4, '0')}.png`);
            const valid = validatePng(file, manifest.profile);
            if (!valid.ok) { frameError = 'FRAMES_INVALID'; abort.abort(); return; }
            recordFrame(workDir, n, { sha256: valid.sha256, bytes: valid.bytes });
            attemptDoc.renderedFrames.push(n);
            completed += 1;
            lastFrameAt = Date.now();
            writeProgress(workDir, { contract: 'reel.agentprogress/v1', jobId: candidate.id, attempt, leaseId: lease.leaseId, executionId, currentFrame: n, totalFrames: frames.length, completedFrames: completed, lastFrameAt: new Date(lastFrameAt).toISOString(), updatedAt: new Date().toISOString() });
            fs.writeFileSync(attemptLog, `${JSON.stringify(attemptDoc, null, 2)}\n`);
            const maxBytes = manifest.limits.maxOutputMb * 1024 * 1024;
            const size = fs.readdirSync(path.join(workDir, 'frames')).reduce((sum, name) => sum + fs.statSync(path.join(workDir, 'frames', name)).size, 0);
            if (size > maxBytes) { frameError = 'OUTPUT_LIMIT'; abort.abort(); }
            const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as JobState;
            if (state.state === 'cancelling') abort.abort();
          });
        },
      });
      await pending;
      await childRecorded;
      if (frameError) failure = frameError;
      if (options.signal?.aborted) terminal = 'interrupted';
      else if (JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).state === 'cancelling') terminal = 'cancelled';
      else if (result.timedOut) failure = 'RENDER_TIMEOUT';
      else if (result.aborted && !failure) failure = 'RENDER_STALLED';
      if (failure) return this.finish(dir, candidate, running, lease, attemptDoc, attemptLog, workDir, terminal, failure, failure);
      if (terminal !== 'failed') return this.finish(dir, candidate, running, lease, attemptDoc, attemptLog, workDir, terminal, attemptDoc.error?.message ?? terminal);
      if (!result.ok || result.exitCode !== 0 || !done || completed !== frames.length) return this.finish(dir, candidate, running, lease, attemptDoc, attemptLog, workDir, 'failed', 'RENDER_FAILED', result.stderr || `Blender exited ${result.exitCode}`);
      const published = publish({ jobDir: dir, attemptDir: workDir, attempt: attemptDoc as any, identity, executionId, profile: manifest.profile, frames });
      attemptDoc.outcome = 'succeeded';
      attemptDoc.endedAt = new Date().toISOString();
      attemptDoc.exitCode = 0;
      fs.writeFileSync(attemptLog, `${JSON.stringify(attemptDoc, null, 2)}\n`);
      const terminalState = await this.store.transition(candidate.id, 'succeeded', { expectedRevision: running.revision, actor: 'executor', source: 'local-cli', reason: null, requestId: null, execution: { ...execution, artifactsSha256: published.artifactsSha256 } });
      this.faults?.afterTerminalWrite?.();
      releaseLease(dir, lease.leaseId);
      if (!this.config.executor.keepWorkOnSuccess) {
        removeLeftovers(dir, executionId);
        const workRoot = path.join(dir, 'work');
        if (fs.existsSync(workRoot) && fs.readdirSync(workRoot).length === 0) fs.rmdirSync(workRoot);
      }
      return { outcome: 'succeeded', jobId: candidate.id, reason: terminalState.state };
    } catch (error) {
      const latest = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as JobState;
      if (latest.state === 'succeeded' || latest.state === 'failed' || latest.state === 'cancelled' || latest.state === 'interrupted') throw error;
      const code = errorCode(error, 'RENDER_FAILED');
      return this.finish(dir, candidate, running, lease, attemptDoc, attemptLog, workDir, 'failed', code, (error as Error).message);
    } finally { done = true; clearInterval(poll); }
  }

  private readLastAttempt(dir: string): number {
    const logs = path.join(dir, 'logs');
    return fs.readdirSync(logs).map(name => /^attempt-(\d+)\.json$/.exec(name)).filter(Boolean).reduce((max, match) => Math.max(max, Number(match![1])), 0);
  }

  private async finish(dir: string, candidate: JobState, running: JobState, lease: ReturnType<typeof acquireLease>, attemptDoc: Record<string, any>, attemptLog: string, workDir: string, outcome: 'failed' | 'cancelled' | 'interrupted', code: string, message = code): Promise<RunOutcome> {
    attemptDoc.outcome = outcome;
    attemptDoc.endedAt = new Date().toISOString();
    attemptDoc.error = outcome === 'failed' ? { code, message } : null;
    writeAttempt(workDir, attemptDoc);
    fs.writeFileSync(attemptLog, `${JSON.stringify(attemptDoc, null, 2)}\n`);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as JobState;
    let terminalState = state;
    if (outcome === 'cancelled' && state.state === 'running') terminalState = await this.store.transition(candidate.id, 'cancelling', { expectedRevision: state.revision, actor: 'cancel', source: 'local-cli', reason: 'executor observed cancellation', requestId: null });
    if (outcome === 'cancelled') terminalState = await this.store.transition(candidate.id, 'cancelled', { expectedRevision: terminalState.revision, actor: 'executor', source: 'local-cli', reason: message, requestId: null });
    else terminalState = await this.store.transition(candidate.id, outcome, { expectedRevision: state.revision, actor: 'executor', source: 'local-cli', reason: message, requestId: null, error: outcome === 'failed' ? { code, message } : null });
    this.faults?.afterTerminalWrite?.();
    releaseLease(dir, lease.leaseId);
    return { outcome, jobId: candidate.id, reason: message };
  }
}

function combineSignals(first: AbortSignal, second: AbortSignal): AbortSignal {
  const controller = new AbortController();
  if (first.aborted || second.aborted) controller.abort();
  else {
    first.addEventListener('abort', () => controller.abort(), { once: true });
    second.addEventListener('abort', () => controller.abort(), { once: true });
  }
  return controller.signal;
}
