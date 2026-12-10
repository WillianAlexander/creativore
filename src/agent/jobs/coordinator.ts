import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../../contracts/registry.js';
import type { Issue } from '../../contracts/issues.js';
import type { AgentConfig } from '../config.js';
import { AgentError } from '../errors.js';
import { parseIJson, canonicalSha256 } from '../store/canonical.js';
import { currentIdentity, classifyHolder } from '../store/identity.js';
import { acquireLock, breakLock, inspectLock, type LockInspection } from '../store/lock.js';
import { writeFileAtomic } from '../store/atomic.js';
import { JobStore, type JobRecord, type JobState } from './store.js';
import { lineHash, readEvents } from './events.js';
import { rebuildQueue, queueStatus, type QueueStatus } from './queue.js';
import { classifyLease, readLease, releaseLease } from '../exec/lease.js';
import { inspectProcess, killProcessTree } from '../exec/procinfo.js';

export interface CoordinatorOptions {
  repoRoot: string;
  home: string;
  config: AgentConfig;
  identity?: ReturnType<typeof currentIdentity>;
  validate?: (doc: unknown, config: AgentConfig, repoRoot: string, file: string) => { ok: boolean; issues: Issue[] } | Promise<{ ok: boolean; issues: Issue[] }>;
  faults?: { jobStore?: ConstructorParameters<typeof JobStore>[0]['faults'] };
}
export interface RecoveryAction { jobId: string | null; code: string; action: string | null; detail: string }

function error(code: AgentError['code'], message: string): AgentError { return new AgentError(code, message); }

export class Coordinator {
  private readonly root: string;
  private readonly home: string;
  private readonly config: AgentConfig;
  private readonly identity: ReturnType<typeof currentIdentity>;
  private readonly validate: NonNullable<CoordinatorOptions['validate']>;
  private readonly store: JobStore;
  private readonly waitMs: number;
  private readonly coordinatorLock: string;

  constructor(options: CoordinatorOptions) {
    this.root = path.resolve(options.repoRoot);
    this.home = path.resolve(options.home);
    this.config = options.config;
    this.identity = options.identity ?? currentIdentity();
    this.validate = options.validate ?? ((doc, config, root, file) => requireValidateJob(doc, config, root, file));
    this.waitMs = options.config.coordinator?.lockWaitMs ?? 5000;
    this.coordinatorLock = path.join(this.home, 'coordinator', 'coordinator.lock');
    this.store = new JobStore({ home: this.home, lockWaitMs: this.waitMs, identity: this.identity, faults: options.faults?.jobStore });
  }

  async submit(manifestText: string, options: { source: 'local-cli' | 'remote'; requestId: string | null }): Promise<{ outcome: 'created' | 'existing'; job: JobState; issues?: Issue[] }> {
    const maxBytes = this.config.coordinator?.maxManifestBytes ?? 1048576;
    if (Buffer.byteLength(manifestText, 'utf8') > maxBytes) throw error('MANIFEST_INVALID', `manifest exceeds maximum size of ${maxBytes} bytes`);
    let doc: unknown;
    try { doc = parseIJson(manifestText); }
    catch (cause) { throw error('MANIFEST_INVALID', (cause as Error).message); }
    const structure = validateDocument(doc, 'agentjob', 'manifest');
    if (!structure.ok) throw error('JOB_INVALID', `invalid job manifest: ${structure.issues.map(issue => issue.message).join('; ')}`);
    const manifestHash = canonicalSha256(doc);
    fs.mkdirSync(path.dirname(this.coordinatorLock), { recursive: true });
    const lock = await acquireLock(this.coordinatorLock, 'coordinator', { waitMs: this.waitMs, command: 'agent submit' });
    let created = false;
    let record: JobRecord;
    try {
      const result = await this.store.create(doc, manifestHash, options);
      record = result.job;
      if (result.outcome === 'existing') return { outcome: 'existing', job: (await this.store.read(record.id)).state! };
      created = true;
    } finally { await lock.release(); }
    if (!created) throw new Error('unreachable');
    const claim = { kind: 'validation' as const, instanceId: this.identity.instanceId, pid: this.identity.pid, hostname: this.identity.hostname, platform: this.identity.platform, processStart: this.identity.processStart, at: this.identity.at };
    let state = await this.store.transition(record.id, 'validating', { expectedRevision: 1, actor: 'coordinator', source: options.source, reason: null, requestId: options.requestId, claim });
    let result: { ok: boolean; issues: Issue[] };
    try { result = await this.validate(doc, this.config, this.root, 'manifest'); }
    catch (cause) { result = { ok: false, issues: [{ severity: 'error', code: 'JOB_INVALID', file: 'manifest', pointer: '', message: (cause as Error).message }] }; }
    const view = await this.store.read(record.id);
    const latest = view.state!;
    if (latest.state === 'validating' && latest.revision === state.revision) {
      try {
        state = await this.store.transition(record.id, result.ok ? 'ready' : 'failed', { expectedRevision: state.revision, actor: 'coordinator', source: options.source, reason: result.ok ? null : 'environment validation failed', requestId: options.requestId, claim: null, error: result.ok ? null : { code: 'JOB_INVALID', message: 'environment validation failed', issues: result.issues } });
      } catch (cause) {
        if (!(cause instanceof AgentError) || cause.code !== 'REVISION_CONFLICT') throw cause;
        const refreshed = (await this.store.read(record.id)).state!;
        state = refreshed.state === 'cancelling' ? await this.store.transition(record.id, 'cancelled', { expectedRevision: refreshed.revision, actor: 'coordinator', source: options.source, reason: 'cancel acknowledged by validator', requestId: options.requestId, claim: null }) : refreshed;
      }
    } else if (latest.state === 'cancelling') {
      state = await this.store.transition(record.id, 'cancelled', { expectedRevision: latest.revision, actor: 'coordinator', source: options.source, reason: 'cancel acknowledged by validator', requestId: options.requestId, claim: null });
    } else state = latest;
    await this.refreshQueue();
    return { outcome: 'created', job: state, ...(!result.ok ? { issues: result.issues } : {}) };
  }

  async resume(id: string): Promise<unknown> {
    const { resumeJob } = await import('../exec/resume.js');
    return resumeJob({ repoRoot: this.root, home: this.home, config: this.config }, id);
  }

  async cancel(id: string): Promise<JobState> {
    const view = await this.store.read(id);
    const state = view.state!;
    if (state.state === 'cancelled' || state.state === 'cancelling') return state;
    if (state.state === 'queued' || state.state === 'ready' || state.state === 'validating') {
      const result = await this.store.transition(id, state.state === 'validating' ? 'cancelling' : 'cancelled', { expectedRevision: state.revision, actor: 'cancel', source: 'local-cli', reason: null, requestId: null });
      await this.refreshQueue();
      return result;
    }
    if (state.state === 'running') {
      const result = await this.store.transition(id, 'cancelling', { expectedRevision: state.revision, actor: 'cancel', source: 'local-cli', reason: null, requestId: null });
      await this.refreshQueue();
      return result;
    }
    if (state.state === 'interrupted') {
      const result = await this.store.transition(id, 'cancelled', { expectedRevision: state.revision, actor: 'cancel', source: 'local-cli', reason: null, requestId: null });
      await this.refreshQueue();
      return result;
    }
    throw error('JOB_TERMINAL', `job in terminal state ${state.state} cannot be cancelled`);
  }

  async status(): Promise<unknown> {
    const lock = await inspectLock(this.coordinatorLock);
    const listed = await this.store.list();
    const counts = Object.fromEntries(['queued', 'validating', 'ready', 'running', 'cancelling', 'cancelled', 'interrupted', 'succeeded', 'failed'].map(state => [state, listed.states.filter(job => job.state === state).length]));
    const queue: QueueStatus = await queueStatus(this.home, this.store);
    const findings = await this.recover({ dryRun: true });
    const holder = lock.holder ? (({ classification: _classification, ...value }) => value)(lock.holder) : null;
    const document = { contract: 'reel.agentcoordinator/v1', home: this.home, lock: { state: lock.state, holder }, counts, queue: { status: queue }, findings: findings.map(item => ({ jobId: item.jobId, code: item.code, severity: item.code === 'INTEGRITY_FAILED' ? 'error' : 'warn', detail: item.detail, action: item.action })), generatedAt: new Date().toISOString() };
    const validation = validateDocument(document, 'agentcoordinator', 'coordinator status');
    if (!validation.ok) throw error('INTEGRITY_FAILED', `invalid coordinator status: ${validation.issues.map(issue => issue.message).join('; ')}`);
    return document;
  }

  async recover(options: { dryRun: boolean; breakLock?: string }): Promise<RecoveryAction[]> {
    if (!options.dryRun) fs.mkdirSync(path.dirname(this.coordinatorLock), { recursive: true });
    const actions: RecoveryAction[] = [];
    const act = (jobId: string | null, code: string, action: string | null, detail: string): void => { actions.push({ jobId, code, action, detail }); };
    const inspection = await inspectLock(this.coordinatorLock);
    if (inspection.state === 'held-live') {
      if (options.dryRun) return [{ jobId: null, code: 'COORDINATOR_LOCKED', action: null, detail: 'coordinator lock is held by a live process' }];
      throw error('COORDINATOR_LOCKED', 'coordinator lock is held by a live process');
    }
    if (inspection.state === 'held-dead') {
      act(null, 'DEAD_COORDINATOR_LOCK', options.dryRun ? 'break' : 'broken', 'dead coordinator lock');
      if (!options.dryRun) await breakLock(this.coordinatorLock, { allowDead: true });
    }
    if (inspection.state === 'held-unknown') {
      if (options.breakLock !== inspection.holder?.instanceId) {
        if (options.dryRun) return [{ jobId: null, code: 'COORDINATOR_LOCK_UNKNOWN', action: null, detail: 'held-unknown requires the exact breakLock instanceId' }];
        throw error('LOCK_NOT_BREAKABLE', 'unknown coordinator lock requires its exact instanceId');
      }
      act(null, 'UNKNOWN_COORDINATOR_LOCK', options.dryRun ? 'break' : 'broken', 'explicit breakLock instanceId matched');
      if (!options.dryRun) await breakLock(this.coordinatorLock, { allowDead: true, instanceId: options.breakLock });
    }
    const lock = options.dryRun ? null : await acquireLock(this.coordinatorLock, 'coordinator', { waitMs: this.waitMs, command: 'agent recover' });
    try {
      const jobs = path.join(this.home, 'jobs');
      if (!options.dryRun) fs.mkdirSync(jobs, { recursive: true });
      for (const dir of [path.dirname(this.coordinatorLock), jobs]) {
        if (!fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          if (!name.endsWith('.tmp') && !name.includes('.tmp.')) continue;
          act(null, 'LEFTOVER_TEMP', options.dryRun ? 'remove' : 'removed', name);
          if (!options.dryRun) fs.unlinkSync(path.join(dir, name));
        }
      }
      for (const entry of fs.existsSync(jobs) ? fs.readdirSync(jobs, { withFileTypes: true }) : []) {
        const target = path.join(jobs, entry.name);
        if (entry.name.startsWith('.incoming-') && entry.isDirectory()) {
          const recordFile = path.join(target, 'job.json');
          let safe = !fs.existsSync(recordFile);
          if (!safe) {
            try {
              const staged = JSON.parse(fs.readFileSync(recordFile, 'utf8')) as { identity?: Parameters<typeof classifyHolder>[0] };
              safe = classifyHolder(staged.identity ?? {}) === 'dead';
            } catch { safe = false; }
          }
          if (safe) { act(null, 'INCOMING_LEFTOVER', options.dryRun ? 'remove' : 'removed', entry.name); if (!options.dryRun) fs.rmSync(target, { recursive: true, force: true }); }
          else act(null, 'INCOMING_HELD_UNKNOWN', null, `${entry.name}: staged owner is not proven dead`);
          continue;
        }
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue;
        const jobLockFile = path.join(target, 'job.lock');
        let jobInspection: LockInspection = await inspectLock(jobLockFile);
        if (jobInspection.state === 'held-live' || jobInspection.state === 'held-unknown' || jobInspection.state === 'invalid') { act(entry.name, 'JOB_LOCKED', null, `job lock is ${jobInspection.state}`); continue; }
        if (jobInspection.state === 'held-dead') {
          act(entry.name, 'DEAD_JOB_LOCK', options.dryRun ? 'break' : 'broken', 'dead job lock');
          if (!options.dryRun) await breakLock(jobLockFile, { allowDead: true });
        }
        if (options.dryRun) {
          await this.inspectJobRecovery(entry.name, target, act);
        } else {
          const held = await acquireLock(jobLockFile, 'job', { waitMs: this.waitMs, command: 'agent recover job' });
          let pending: { to: 'queued' | 'cancelled' | 'interrupted'; revision: number; reason: string; leaseId?: string } | undefined;
          try { pending = await this.recoverJob(entry.name, target, act, false); } finally { await held.release(); }
          if (pending) {
            await this.store.transition(entry.name, pending.to, { expectedRevision: pending.revision, actor: 'recover', source: 'recover', reason: pending.reason, requestId: null, claim: null });
            if (pending.leaseId) releaseLease(target, pending.leaseId);
          }
        }
        if (!options.dryRun) {
          for (const name of fs.readdirSync(target)) if (name.endsWith('.tmp') || name.includes('.tmp.')) { fs.unlinkSync(path.join(target, name)); act(entry.name, 'LEFTOVER_TEMP', 'removed', name); }
        } else {
          for (const name of fs.readdirSync(target)) if (name.endsWith('.tmp') || name.includes('.tmp.')) act(entry.name, 'LEFTOVER_TEMP', 'remove', name);
        }
      }
      if (options.dryRun) {
        const status = await queueStatus(this.home, this.store);
        if (status !== 'fresh') act(null, 'QUEUE_STALE', 'rebuild', `queue is ${status}`);
      } else { await rebuildQueue(this.home, this.store); act(null, 'QUEUE_REBUILT', 'rebuilt', 'queue refreshed from job states'); }
      return actions;
    } finally { await lock?.release(); }
  }

  private async inspectJobRecovery(id: string, dir: string, act: (id: string | null, code: string, action: string | null, detail: string) => void): Promise<void> { await this.recoverJob(id, dir, act, true); }

  private async recoverJob(id: string, dir: string, act: (id: string | null, code: string, action: string | null, detail: string) => void, dryRun: boolean): Promise<{ to: 'queued' | 'cancelled' | 'interrupted'; revision: number; reason: string; leaseId?: string } | undefined> {
    let record: JobRecord;
    let state: JobState;
    let history: ReturnType<typeof readEvents>;
    try {
      record = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8')) as JobRecord;
      state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')) as JobState;
      history = readEvents(path.join(dir, 'events.jsonl'));
      if (!validateDocument(record, 'agentjobrecord', 'job.json').ok || !validateDocument(state, 'agentjobstate', 'state.json').ok || canonicalSha256(record.manifest) !== record.manifestSha256 || record.manifestSha256 !== state.manifestSha256) throw new Error('invalid job files or manifest hash mismatch');
    } catch (cause) { act(id, 'INTEGRITY_FAILED', null, (cause as Error).message); return; }
    if (!history.chain.ok) { act(id, 'INTEGRITY_FAILED', null, `event chain broken at ${history.chain.brokenAt}`); return; }
    if (history.tail === 'incomplete' && history.events.length === 0) { act(id, 'INTEGRITY_FAILED', null, 'no complete event exists before the incomplete tail'); return; }
    if (history.tail === 'incomplete') {
      const original = fs.readFileSync(path.join(dir, 'events.jsonl'));
      const newline = original.lastIndexOf(10);
      const backup = path.join(dir, `events.jsonl.corrupt-${Date.now()}`);
      act(id, 'TORN_EVENT_TAIL', dryRun ? 'backup and truncate last line' : 'backed up and truncated last line', backup);
      if (!dryRun) { fs.writeFileSync(backup, original); fs.writeFileSync(path.join(dir, 'events.jsonl'), original.subarray(0, newline + 1)); }
      history = readEvents(path.join(dir, 'events.jsonl'));
    } else if (history.tail === 'missing-newline') {
      act(id, 'EVENT_NEWLINE', dryRun ? 'append newline' : 'newline appended', 'last event is complete');
      if (!dryRun) fs.appendFileSync(path.join(dir, 'events.jsonl'), '\n');
    }
    const last = history.events.at(-1);
    if (!last) { act(id, 'INTEGRITY_FAILED', null, 'event history is empty'); return; }
    if (state.revision > last.revision) { act(id, 'INTEGRITY_FAILED', null, 'state is ahead of event history'); return; }
    if (state.revision === last.revision - 1 && last.revision === state.revision + 1 && last.prev === state.lastEventHash && last.from === state.state) {
      act(id, 'STATE_BEHIND', dryRun ? 'reconcile state from event' : 'reconciled state from event', 'one complete event is ahead');
      if (!dryRun) {
        const next: JobState = { ...state, state: last.to, revision: last.revision, lastEventSeq: last.seq, lastEventHash: lineHash(history.lines.at(-1)!), updatedAt: last.at, claim: last.claim, error: last.error };
        writeFileAtomic(path.join(dir, 'state.json'), `${JSON.stringify(next, null, 2)}\n`);
        state = next;
      }
    } else if (state.revision !== last.revision || state.lastEventHash !== lineHash(history.lines[state.revision - 1] ?? '')) { act(id, 'INTEGRITY_FAILED', null, 'state and event history do not agree'); return; }
    if (['running', 'interrupted', 'succeeded', 'failed', 'cancelled', 'ready'].includes(state.state) || (state.state === 'cancelling' && state.execution)) {
      const lease = readLease(dir);
      if (state.state === 'running' && !lease) { act(id, 'INTEGRITY_FAILED', null, 'running state has no execution lease'); return; }
      if (state.state === 'interrupted' && !lease) { act(id, 'INTERRUPTED_NO_LEASE', null, 'interrupted state has no lease; left unchanged'); return; }
      if (lease === 'invalid') { act(id, 'INTEGRITY_FAILED', null, 'execution lease is invalid'); return; }
      if (lease && state.execution?.leaseId !== lease.leaseId && state.state !== 'ready') { act(id, 'INTEGRITY_FAILED', null, 'execution leaseId does not match state'); return; }
      if (state.state === 'ready' && lease && lease.child) { act(id, 'INTEGRITY_FAILED', null, 'ready state has lease with child'); return; }
      if (!lease) return;
      const classified = await classifyLease(lease);
      if (classified.executor === 'live') { act(id, 'EXECUTOR_LIVE', null, 'execution lease owner is live'); return; }
      if (classified.executor === 'unknown') { act(id, 'EXECUTOR_UNKNOWN', null, 'execution lease owner is unknown'); return; }
      if (classified.child === 'unknown') { act(id, 'CHILD_UNKNOWN', null, 'child identity is unknown; left untouched'); return; }
      if (classified.child === 'verified-live') {
        act(id, 'ORPHAN_CHILD', dryRun ? 'kill verified child then recover' : 'kill verified child then recover', `verified Blender child pid=${lease.child!.pid}`);
        if (dryRun) return;
        await killProcessTree(lease.child!.pid);
        const deadline = Date.now() + 5000;
        let gone = false;
        while (Date.now() < deadline) {
          const info = await inspectProcess(lease.child!.pid);
          if (info.status === 'gone' || info.processStart !== lease.child!.processStart) { gone = true; break; }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (!gone) { act(id, 'CHILD_NOT_GONE', null, 'verified child did not exit within 5000ms'); return; }
      }
      if (state.state === 'running') {
        act(id, 'RECOVER_RUNNING', 'running → interrupted', classified.child === 'verified-live' ? 'verified child terminated' : 'executor and child are dead');
        return dryRun ? undefined : { to: 'interrupted', revision: state.revision, reason: 'recovered after executor termination', leaseId: lease.leaseId };
      }
      if (state.state === 'cancelling' && state.execution) {
        act(id, 'RECOVER_CANCELLING', 'cancelling → cancelled', 'execution owner is dead');
        return dryRun ? undefined : { to: 'cancelled', revision: state.revision, reason: 'recovered cancellation after executor termination', leaseId: lease.leaseId };
      }
      if (['interrupted', 'succeeded', 'failed', 'cancelled'].includes(state.state)) {
        act(id, 'RELEASE_TERMINAL_LEASE', 'remove lease', `state is already ${state.state}`);
        if (!dryRun) releaseLease(dir, lease.leaseId);
        return;
      }
      if (state.state === 'ready' && !lease.child) {
        act(id, 'RELEASE_READY_LEASE', 'remove lease', 'dead lease created before state transition');
        if (!dryRun) releaseLease(dir, lease.leaseId);
        return;
      }
      return;
    }
    if (state.state === 'validating' || state.state === 'cancelling') {
      const claim = state.claim;
      if (!claim || !validateClaim(claim)) { act(id, 'CLAIM_INCONSISTENT', null, `${state.state} has no valid validation claim`); return; }
      const classification = classifyHolder(claim);
      if (classification === 'unknown' || classification === 'live') { act(id, 'CLAIM_HELD', null, `validation claim is held-${classification}`); return; }
      const nextState = state.state === 'validating' ? 'queued' : 'cancelled';
      act(id, 'DEAD_VALIDATION_CLAIM', dryRun ? `${state.state} → ${nextState}` : `${state.state} → ${nextState}`, 'claim owner is dead');
      if (!dryRun) return { to: nextState, revision: state.revision, reason: 'validation claim owner is dead' };
    }
    return undefined;
  }

  private async refreshQueue(): Promise<void> {
    try {
      fs.mkdirSync(path.dirname(this.coordinatorLock), { recursive: true });
      const lock = await acquireLock(this.coordinatorLock, 'coordinator', { waitMs: 0, command: 'queue refresh' });
      try { await rebuildQueue(this.home, this.store); } finally { await lock.release(); }
    } catch { /* queue is a derived index and may remain stale */ }
  }
}

function validateClaim(value: unknown): value is NonNullable<JobState['claim']> {
  if (!value || typeof value !== 'object') return false;
  const claim = value as Record<string, unknown>;
  return claim.kind === 'validation' && typeof claim.instanceId === 'string' && typeof claim.pid === 'number' && typeof claim.hostname === 'string' && typeof claim.platform === 'string' && (claim.processStart === null || typeof claim.processStart === 'string') && typeof claim.at === 'string' && Number.isFinite(Date.parse(claim.at));
}

function requireValidateJob(doc: unknown, config: AgentConfig, root: string, file: string): { ok: boolean; issues: Issue[] } {
  return validateJobImport(doc, config, root, file);
}
import { validateJob as validateJobImport } from './validate.js';
