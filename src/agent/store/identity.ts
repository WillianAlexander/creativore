import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

export interface InstanceIdentity {
  instanceId: string;
  pid: number;
  hostname: string;
  platform: string;
  processStart: string | null;
  at: string;
}

function readProcessStart(pid: number): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return null;
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    return fields[19] ?? null;
  } catch {
    return null;
  }
}

let identity: InstanceIdentity | undefined;

export function currentIdentity(): InstanceIdentity {
  identity ??= {
    instanceId: crypto.randomUUID(),
    pid: process.pid,
    hostname: os.hostname(),
    platform: process.platform,
    processStart: readProcessStart(process.pid),
    at: new Date().toISOString(),
  };
  return identity;
}

export interface HolderIdentity {
  instanceId: string;
  pid: number;
  hostname: string;
  platform: string;
  processStart: string | null;
  at?: string;
  createdAt?: string;
}

export function classifyHolder(holder: Partial<HolderIdentity>): 'live' | 'dead' | 'unknown' {
  const recordedAt = holder.at ?? holder.createdAt;
  if (typeof holder.instanceId !== 'string' || !holder.instanceId ||
    !Number.isInteger(holder.pid) || (holder.pid ?? 0) < 1 ||
    typeof holder.hostname !== 'string' || !holder.hostname ||
    typeof holder.platform !== 'string' || !holder.platform ||
    !(holder.processStart === null || (typeof holder.processStart === 'string' && holder.processStart.length > 0)) ||
    typeof recordedAt !== 'string' || !Number.isFinite(Date.parse(recordedAt))) return 'unknown';
  if (holder.hostname.toLowerCase() !== os.hostname().toLowerCase()) return 'unknown';
  try {
    process.kill(holder.pid!, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return 'dead';
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return 'unknown';
  }
  if (holder.platform === 'linux' && holder.processStart !== null) {
    const start = readProcessStart(holder.pid!);
    if (start !== null) return start === holder.processStart ? 'live' : 'dead';
  }
  return 'live';
}
