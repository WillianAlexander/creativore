import fs from 'node:fs';
import { validateDocument } from '../../contracts/registry.js';
import { ENGINE_VERSION } from '../../shared/meta.js';
import { AgentError } from '../errors.js';
import { classifyHolder, currentIdentity, type HolderIdentity } from './identity.js';

export interface LockHolder extends HolderIdentity {
  kind: 'coordinator' | 'job';
  createdAt: string;
  command: string;
  agentVersion: string;
  classification: 'live' | 'dead' | 'unknown';
}
export type LockInspection = { state: 'free' | 'held-live' | 'held-dead' | 'held-unknown' | 'invalid'; holder: LockHolder | null };

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function inspectLock(file: string): Promise<LockInspection> {
  let document: unknown;
  try { document = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'free', holder: null };
    return { state: 'invalid', holder: null };
  }
  if (!validateDocument(document, 'agentlock', file).ok) return { state: 'invalid', holder: null };
  const doc = document as Omit<LockHolder, 'classification'>;
  const classification = classifyHolder(doc);
  return { state: `held-${classification}` as LockInspection['state'], holder: { ...doc, classification } };
}

export async function acquireLock(
  file: string,
  kind: 'coordinator' | 'job',
  options: { waitMs: number; command: string },
): Promise<{ release(): Promise<void> }> {
  const identity = currentIdentity();
  const document = {
    contract: 'reel.agentlock/v1', kind, instanceId: identity.instanceId, pid: identity.pid,
    hostname: identity.hostname, platform: identity.platform, processStart: identity.processStart,
    createdAt: new Date().toISOString(), command: options.command, agentVersion: ENGINE_VERSION,
  };
  const validation = validateDocument(document, 'agentlock', file);
  if (!validation.ok) throw new AgentError('MANIFEST_INVALID', `invalid lock document: ${validation.issues.map(issue => issue.message).join('; ')}`);
  const started = Date.now();
  for (;;) {
    try {
      const handle = await fs.promises.open(file, 'wx');
      try { await handle.writeFile(`${JSON.stringify(document, null, 2)}\n`); await handle.sync(); }
      catch (error) { await handle.close(); await fs.promises.unlink(file).catch(() => {}); throw error; }
      await handle.close();
      return { release: async () => {
        const current = await inspectLock(file);
        if (current.holder?.instanceId === identity.instanceId) await fs.promises.unlink(file).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
      } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    let state = await inspectLock(file);
    if (state.state === 'invalid') {
      await delay(50);
      state = await inspectLock(file);
      if (state.state === 'invalid') throw new AgentError('LOCK_NOT_BREAKABLE', `invalid ${kind} lock: ${file}`);
    }
    const elapsed = Date.now() - started;
    if (elapsed >= options.waitMs) {
      const code = kind === 'coordinator' ? 'COORDINATOR_LOCKED' : 'JOB_LOCKED';
      const holder = state.holder;
      const summary = holder ? `instanceId=${holder.instanceId}, pid=${holder.pid}, hostname=${holder.hostname}, createdAt=${holder.createdAt}, classification=${holder.classification}` : 'holder unavailable';
      throw new AgentError(code, `${kind} lock is held (${summary})`);
    }
    await delay(Math.min(50, Math.max(1, options.waitMs - elapsed)));
  }
}

export async function breakLock(file: string, options: { allowDead: true; instanceId?: string }): Promise<void> {
  const inspection = await inspectLock(file);
  const holder = inspection.holder;
  const breakable = inspection.state === 'held-dead' ||
    (options.instanceId !== undefined && holder?.instanceId === options.instanceId && inspection.state !== 'free');
  if (!breakable || !holder) throw new AgentError('LOCK_NOT_BREAKABLE', `lock cannot be broken: ${inspection.state}`);
  try { await fs.promises.rename(file, `${file}.broken-${holder.instanceId}`); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
