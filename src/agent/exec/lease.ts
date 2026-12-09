import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateDocument } from '../../contracts/registry.js';
import { AgentError } from '../errors.js';
import { writeFileAtomic } from '../store/atomic.js';
import { assertNoLinks } from '../store/fsguard.js';
import { classifyHolder, currentIdentity } from '../store/identity.js';
import { inspectProcess } from './procinfo.js';

export interface LeaseChild {
  pid: number;
  processStart: string | null;
  hostname: string;
  marker: string;
  startedAt: string;
}

export interface AgentLease {
  contract: 'reel.agentlease/v1';
  jobId: string;
  leaseId: string;
  executionId: string;
  attempt: number;
  startRevision: number;
  executor: ReturnType<typeof currentIdentity>;
  child: LeaseChild | null;
  createdAt: string;
}

export interface AcquireLeaseOptions {
  jobId: string;
  attempt: number;
  startRevision: number;
  executionId: string;
}

function leaseFile(jobDir: string): string {
  const file = path.join(jobDir, 'execution.lease');
  assertNoLinks(jobDir, file);
  return file;
}

export function readLease(jobDir: string): AgentLease | null | 'invalid' {
  const file = leaseFile(jobDir);
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return 'invalid';
  }
  if (!validateDocument(value, 'agentlease', file).ok) return 'invalid';
  return value as AgentLease;
}

function holderSummary(lease: AgentLease | null | 'invalid'): string {
  if (!lease || lease === 'invalid') return 'holder unavailable';
  return `leaseId=${lease.leaseId}, instanceId=${lease.executor.instanceId}, pid=${lease.executor.pid}, hostname=${lease.executor.hostname}`;
}

export function acquireLease(jobDir: string, options: AcquireLeaseOptions): AgentLease {
  const identity = currentIdentity();
  const now = new Date().toISOString();
  const lease: AgentLease = {
    contract: 'reel.agentlease/v1',
    jobId: options.jobId,
    leaseId: crypto.randomUUID(),
    executionId: options.executionId,
    attempt: options.attempt,
    startRevision: options.startRevision,
    executor: { ...identity, at: now },
    child: null,
    createdAt: now,
  };
  const file = leaseFile(jobDir);
  const validation = validateDocument(lease, 'agentlease', file);
  if (!validation.ok) throw new AgentError('MANIFEST_INVALID', `invalid execution lease: ${validation.issues.map(issue => issue.message).join('; ')}`);

  let fd: number;
  try {
    fd = fs.openSync(file, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new AgentError('LEASE_HELD', `execution lease is held (${holderSummary(readLease(jobDir))})`);
  }
  try {
    fs.writeFileSync(fd, `${JSON.stringify(lease, null, 2)}\n`);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    try { fs.unlinkSync(file); } catch { /* preserve the original write error */ }
    throw error;
  }
  fs.closeSync(fd);
  return lease;
}

export function recordChild(
  jobDir: string,
  lease: AgentLease,
  child: { pid: number; processStart: string | null; marker: string },
): AgentLease {
  const file = leaseFile(jobDir);
  const current = readLease(jobDir);
  if (!current || current === 'invalid' || current.leaseId !== lease.leaseId) {
    throw new AgentError('LEASE_HELD', 'execution lease is no longer owned by this executor');
  }
  const updated: AgentLease = {
    ...current,
    child: {
      ...child,
      hostname: os.hostname(),
      startedAt: new Date().toISOString(),
    },
  };
  const validation = validateDocument(updated, 'agentlease', file);
  if (!validation.ok) throw new AgentError('MANIFEST_INVALID', `invalid execution lease: ${validation.issues.map(issue => issue.message).join('; ')}`);
  writeFileAtomic(file, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

export function releaseLease(jobDir: string, leaseId: string): boolean {
  const file = leaseFile(jobDir);
  const current = readLease(jobDir);
  if (!current || current === 'invalid' || current.leaseId !== leaseId) return false;
  const released = `${file}.released-${leaseId}`;
  if (fs.existsSync(released)) return false;
  try { fs.renameSync(file, released); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  const moved = readLeaseFile(released);
  if (moved?.leaseId !== leaseId) return false;
  fs.unlinkSync(released);
  return true;
}

function readLeaseFile(file: string): AgentLease | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return validateDocument(value, 'agentlease', file).ok ? value as AgentLease : null;
  } catch { return null; }
}

export async function classifyLease(lease: AgentLease): Promise<{
  executor: 'live' | 'dead' | 'unknown';
  child: 'none' | 'verified-live' | 'dead' | 'unknown';
}> {
  const executor = classifyHolder(lease.executor);
  if (!lease.child) return { executor, child: 'none' };
  if (lease.child.hostname.toLowerCase() !== os.hostname().toLowerCase()) return { executor, child: 'unknown' };
  const processInfo = await inspectProcess(lease.child.pid);
  if (processInfo.status === 'gone') return { executor, child: 'dead' };
  if (processInfo.status === 'unknown') return { executor, child: 'unknown' };
  if (processInfo.processStart !== lease.child.processStart) return { executor, child: 'dead' };
  if (!processInfo.processStart || !processInfo.commandLine || !processInfo.commandLine.includes(lease.child.marker)) {
    return { executor, child: 'unknown' };
  }
  return { executor, child: 'verified-live' };
}

export async function breakOrphanLease(jobDir: string, leaseId: string): Promise<boolean> {
  const file = leaseFile(jobDir);
  const lease = readLease(jobDir);
  if (!lease || lease === 'invalid' || lease.leaseId !== leaseId) return false;
  const classification = await classifyLease(lease);
  if (classification.executor !== 'dead' || !['none', 'dead'].includes(classification.child)) return false;
  const broken = `${file}.broken-${leaseId}`;
  if (fs.existsSync(broken)) return false;
  try { fs.renameSync(file, broken); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return true;
}
