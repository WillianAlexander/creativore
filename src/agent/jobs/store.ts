import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../../contracts/registry.js';
import { AgentError } from '../errors.js';
import { appendLine, renameDirWithRetry, writeFileAtomic } from '../store/atomic.js';
import { canonicalSha256 } from '../store/canonical.js';
import { assertNoLinks, jobDirFor } from '../store/fsguard.js';
import { currentIdentity } from '../store/identity.js';
import { acquireLock, inspectLock } from '../store/lock.js';
import { buildEvent, lineHash, readEvents, type JobClaim, type JobEvent, type JobExecution } from './events.js';
import { checkTransition, CURRENT_PHASE, type JobStateName, type TransitionActor } from './states.js';

export interface JobRecord {
  contract: 'reel.agentjobrecord/v1'; id: string; receivedAt: string; source: 'local-cli' | 'remote'; requestId: string | null; manifestSha256: string; manifest: unknown;
}
export interface JobState {
  contract: 'reel.agentjobstate/v1'; id: string; state: JobStateName; revision: number; lastEventSeq: number; lastEventHash: string; claim: JobClaim | null; execution?: JobExecution | null; error: { code: string; message: string; issues?: unknown[] } | null; createdAt: string; updatedAt: string; manifestSha256: string;
}
export interface JobStoreOptions {
  home: string; lockWaitMs: number; identity?: ReturnType<typeof currentIdentity>; faults?: { afterEventAppend?: () => void };
}
export interface TransitionOptions {
  expectedRevision: number; actor: TransitionActor; source: 'local-cli' | 'remote' | 'recover'; reason: string | null; requestId: string | null; claim?: JobClaim | null; execution?: JobExecution | null; error?: JobState['error'];
}
export interface JobView {
  record: JobRecord | null; state: JobState | null; events: JobEvent[]; consistency: 'consistent' | 'write-in-progress' | 'state-behind' | 'inconsistent'; findings: Array<{ code: string; detail: string }>;
}

export class JobStore {
  private readonly home: string;
  private readonly lockWaitMs: number;
  private readonly identity: ReturnType<typeof currentIdentity>;
  private readonly faults: JobStoreOptions['faults'];

  constructor(options: JobStoreOptions) {
    this.home = path.resolve(options.home);
    this.lockWaitMs = options.lockWaitMs;
    this.identity = options.identity ?? currentIdentity();
    this.faults = options.faults;
  }

  /** Caller must hold coordinator.lock while creating to serialize job-id uniqueness. */
  async create(manifestValue: unknown, manifestSha256: string, options: { source: 'local-cli' | 'remote'; requestId: string | null }): Promise<{ outcome: 'created' | 'existing'; job: JobRecord }> {
    const manifestCheck = validateDocument(manifestValue, 'agentjob', 'manifest');
    if (!manifestCheck.ok) throw new AgentError('MANIFEST_INVALID', 'invalid job manifest');
    const manifest = manifestValue as Record<string, unknown>;
    const id = String(manifest.id);
    const dir = jobDirFor(this.home, id);
    fs.mkdirSync(path.join(this.home, 'jobs'), { recursive: true });
    assertNoLinks(this.home, dir);
    if (fs.existsSync(dir)) {
      const existing = this.readRecord(dir);
      if (existing.manifestSha256 !== manifestSha256) throw new AgentError('JOB_ID_CONFLICT', `job id ${id} already exists with a different manifest`);
      return { outcome: 'existing', job: existing };
    }
    if (canonicalSha256(manifestValue) !== manifestSha256) throw new AgentError('MANIFEST_INVALID', 'manifestSha256 does not match canonical manifest');
    const stage = path.join(this.home, 'jobs', `.incoming-${this.identity.instanceId}`);
    if (fs.existsSync(stage)) throw new AgentError('PATH_UNSAFE', `staging folder already exists: ${stage}`);
    try {
      fs.mkdirSync(stage);
      for (const name of ['logs', 'work', 'artifacts']) fs.mkdirSync(path.join(stage, name));
      const now = new Date().toISOString();
      const record: JobRecord = { contract: 'reel.agentjobrecord/v1', id, receivedAt: now, source: options.source, requestId: options.requestId, manifestSha256, manifest };
      const event: JobEvent = { contract: 'reel.agentjobevent/v1', seq: 1, at: now, op: 'received', from: null, to: 'queued', revision: 1, actor: { instanceId: this.identity.instanceId, pid: this.identity.pid, source: options.source }, requestId: options.requestId, reason: null, prev: '0'.repeat(64), claim: null, execution: null, error: null };
      const line = buildEvent(event);
      const state: JobState = { contract: 'reel.agentjobstate/v1', id, state: 'queued', revision: 1, lastEventSeq: 1, lastEventHash: lineHash(line), claim: null, execution: null, error: null, createdAt: now, updatedAt: now, manifestSha256 };
      this.writeDocument(path.join(stage, 'job.json'), record, 'agentjobrecord');
      appendLine(path.join(stage, 'events.jsonl'), line);
      this.writeDocument(path.join(stage, 'state.json'), state, 'agentjobstate');
      assertNoLinks(this.home, stage);
      try { renameDirWithRetry(stage, dir); }
      catch (error) {
        if (!fs.existsSync(dir)) throw error;
        const existing = this.readRecord(dir);
        if (existing.manifestSha256 !== manifestSha256) throw new AgentError('JOB_ID_CONFLICT', `job id ${id} already exists with a different manifest`);
        return { outcome: 'existing', job: existing };
      }
      return { outcome: 'created', job: record };
    } catch (error) {
      fs.rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  }

  async transition(id: string, to: JobStateName, options: TransitionOptions): Promise<JobState> {
    const dir = this.jobDir(id);
    const lock = await acquireLock(path.join(dir, 'job.lock'), 'job', { waitMs: this.lockWaitMs, command: 'job transition' });
    try {
      const state = this.readState(dir);
      if (state.revision !== options.expectedRevision) throw new AgentError('REVISION_CONFLICT', `expected revision ${options.expectedRevision}, found ${state.revision}`);
      checkTransition(state.state, to, options.actor, { phase: CURRENT_PHASE });
      const revision = state.revision + 1;
      const claim = options.claim === undefined ? state.claim : options.claim;
      const nextClaim = to === 'validating' || (to === 'cancelling' && state.state === 'validating') ? claim : null;
      if ((to === 'validating' || (to === 'cancelling' && state.state === 'validating')) && !nextClaim) throw new AgentError('INTEGRITY_FAILED', `state ${to} requires a validation claim`);
      if (to === 'running' && state.state === 'ready' && !options.execution) throw new AgentError('INTEGRITY_FAILED', 'state running requires an execution identity');
      if (state.state === 'running' && !state.execution) throw new AgentError('INTEGRITY_FAILED', 'state running requires an execution identity');
      if (to === 'cancelled' && options.actor === 'executor' && !state.execution) throw new AgentError('INTEGRITY_FAILED', 'executor cancellation requires an execution identity');
      const startsNewExecution = state.state === 'ready' && to === 'running';
      if (!startsNewExecution && options.execution && state.execution && (options.execution.leaseId !== state.execution.leaseId || options.execution.executionId !== state.execution.executionId || options.execution.attempt !== state.execution.attempt || options.execution.startedAt !== state.execution.startedAt)) throw new AgentError('INTEGRITY_FAILED', 'execution identity cannot change during a transition');
      const clearsExecutionOnResume = state.state === 'interrupted' && to === 'ready' && options.actor === 'resume';
      const execution = clearsExecutionOnResume ? null : startsNewExecution ? options.execution! : options.execution ?? state.execution ?? null;
      const now = new Date().toISOString();
      const event: JobEvent = { contract: 'reel.agentjobevent/v1', seq: revision, at: now, op: options.source === 'recover' ? 'recovered' : 'transition', from: state.state, to, revision, actor: { instanceId: this.identity.instanceId, pid: this.identity.pid, source: options.actor === 'executor' ? 'executor' : options.source }, requestId: options.requestId, reason: options.reason, prev: state.lastEventHash, claim: nextClaim, execution, error: options.error ?? null };
      const line = buildEvent(event);
      appendLine(path.join(dir, 'events.jsonl'), line);
      this.faults?.afterEventAppend?.();
      const next: JobState = { ...state, state: to, revision, lastEventSeq: revision, lastEventHash: lineHash(line), updatedAt: now, claim: nextClaim, execution, error: options.error ?? null };
      this.writeDocument(path.join(dir, 'state.json'), next, 'agentjobstate');
      return next;
    } finally { await lock.release(); }
  }

  async read(id: string): Promise<JobView> {
    const dir = this.jobDir(id);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const snapshot = this.readSnapshot(dir);
      if (snapshot.findings.length > 0) return snapshot.view;
      const after = this.captureFile(path.join(dir, 'state.json'), () => this.readState(dir));
      if (after.error) return this.invalidView(snapshot.view, [after.error]);
      if (snapshot.view.state!.revision === after.value!.revision) return await this.judge(dir, snapshot.view.record!, after.value!, snapshot.history!);
    }
    const lock = await acquireLock(path.join(dir, 'job.lock'), 'job', { waitMs: this.lockWaitMs, command: 'job read' });
    try {
      const snapshot = this.readSnapshot(dir);
      if (snapshot.findings.length > 0) return snapshot.view;
      return await this.judge(dir, snapshot.view.record!, snapshot.view.state!, snapshot.history!);
    } finally { await lock.release(); }
  }

  async list(): Promise<{ states: JobState[]; findings: Array<{ id: string; code: string; detail: string }> }> {
    const jobs = path.join(this.home, 'jobs');
    const states: JobState[] = [];
    const findings: Array<{ id: string; code: string; detail: string }> = [];
    if (!fs.existsSync(jobs)) return { states, findings };
    for (const entry of fs.readdirSync(jobs, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.incoming-')) continue;
      try {
        const view = await this.read(entry.name);
        if (view.consistency === 'inconsistent') {
          for (const finding of view.findings) findings.push({ id: entry.name, ...finding });
        } else if (view.state) states.push(view.state);
      } catch (error) { findings.push({ id: entry.name, code: 'INTEGRITY_FAILED', detail: (error as Error).message }); }
    }
    return { states, findings };
  }

  async verify(id: string): Promise<JobView> { return this.read(id); }

  private async judge(dir: string, record: JobRecord, state: JobState, history: ReturnType<typeof readEvents>): Promise<JobView> {
    const findings: JobView['findings'] = [];
    let consistency: JobView['consistency'] = 'consistent';
    const add = (code: string, detail: string): void => { findings.push({ code, detail }); consistency = 'inconsistent'; };
    if (canonicalSha256(record.manifest) !== record.manifestSha256 || record.manifestSha256 !== state.manifestSha256) add('INTEGRITY_FAILED', 'manifest hash mismatch');
    if (!history.chain.ok) add('INTEGRITY_FAILED', `events.jsonl: event chain broken at ${history.chain.brokenAt}`);
    if (state.lastEventSeq !== state.revision) add('INTEGRITY_FAILED', 'state revision and lastEventSeq differ');
    if (state.revision > history.events.length) add('INTEGRITY_FAILED', 'state is ahead of event history');
    if (history.events.length >= state.revision && lineHash(history.lines[state.revision - 1] ?? '') !== state.lastEventHash) add('INTEGRITY_FAILED', 'state lastEventHash does not match event history');
    if (history.events.length === state.revision + 1 && history.chain.ok && history.events.at(-1)?.prev === state.lastEventHash && history.events.at(-1)?.from === state.state) {
      const lock = await inspectLock(path.join(dir, 'job.lock'));
      consistency = lock.state === 'held-live' ? 'write-in-progress' : 'state-behind';
      findings.push({ code: consistency === 'write-in-progress' ? 'WRITE_IN_PROGRESS' : 'STATE_BEHIND', detail: 'event history is one complete event ahead of state' });
    }
    return { record, state, events: history.events, consistency, findings };
  }

  private readSnapshot(dir: string): { view: JobView; findings: JobView['findings']; history: ReturnType<typeof readEvents> | null } {
    const findings: JobView['findings'] = [];
    const record = this.captureFile(path.join(dir, 'job.json'), () => this.readRecord(dir));
    const state = this.captureFile(path.join(dir, 'state.json'), () => this.readState(dir));
    let history: ReturnType<typeof readEvents> | null = null;
    try { history = readEvents(path.join(dir, 'events.jsonl')); }
    catch (error) { findings.push({ code: 'INTEGRITY_FAILED', detail: `events.jsonl: ${(error as Error).message}` }); }
    if (record.error) findings.push(record.error);
    if (state.error) findings.push(state.error);
    if (history && !history.chain.ok) findings.push({ code: 'INTEGRITY_FAILED', detail: `events.jsonl: event chain broken at ${history.chain.brokenAt}` });
    return {
      findings,
      history,
      view: { record: record.value, state: state.value, events: history?.events ?? [], consistency: findings.length ? 'inconsistent' : 'consistent', findings },
    };
  }

  private captureFile<T>(file: string, read: () => T): { value: T | null; error: JobView['findings'][number] | null } {
    try { return { value: read(), error: null }; }
    catch (error) { return { value: null, error: { code: 'INTEGRITY_FAILED', detail: `${path.basename(file)}: ${(error as Error).message}` } }; }
  }

  private invalidView(view: JobView, findings: JobView['findings']): JobView {
    return { ...view, consistency: 'inconsistent', findings: [...view.findings, ...findings] };
  }

  private jobDir(id: string): string {
    const dir = jobDirFor(this.home, id);
    assertNoLinks(this.home, dir);
    if (!fs.existsSync(dir)) throw new AgentError('JOB_NOT_FOUND', `job not found: ${id}`);
    return dir;
  }

  private readRecord(dir: string): JobRecord {
    return this.readDocument(path.join(dir, 'job.json'), 'agentjobrecord') as JobRecord;
  }

  private readState(dir: string): JobState {
    return this.readDocument(path.join(dir, 'state.json'), 'agentjobstate') as JobState;
  }

  private readDocument(file: string, kind: 'agentjobrecord' | 'agentjobstate'): unknown {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      const result = validateDocument(value, kind, file);
      if (!result.ok) throw new Error(result.issues.map(issue => issue.message).join('; '));
      return value;
    } catch (error) { throw new AgentError('INTEGRITY_FAILED', `invalid ${path.basename(file)}: ${(error as Error).message}`); }
  }

  private writeDocument(file: string, value: unknown, kind: 'agentjobrecord' | 'agentjobstate'): void {
    const validation = validateDocument(value, kind, file);
    if (!validation.ok) throw new AgentError('MANIFEST_INVALID', `invalid ${kind}: ${validation.issues.map(issue => issue.message).join('; ')}`);
    writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
  }
}
