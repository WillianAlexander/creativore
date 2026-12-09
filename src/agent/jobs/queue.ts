import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../../contracts/registry.js';
import { writeFileAtomic } from '../store/atomic.js';
import { JobStore } from './store.js';

export type QueueStatus = 'fresh' | 'stale' | 'missing' | 'invalid';
export interface QueueDocument {
  contract: 'reel.agentqueue/v1';
  generatedAt: string;
  entries: Array<{ id: string; state: string; revision: number; receivedAt: string }>;
}

function queueFile(home: string): string { return path.join(home, 'coordinator', 'queue.json'); }
function compareQueue(a: { id: string; receivedAt: string }, b: { id: string; receivedAt: string }): number {
  if (a.receivedAt < b.receivedAt) return -1;
  if (a.receivedAt > b.receivedAt) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export async function rebuildQueue(home: string, store = new JobStore({ home, lockWaitMs: 5000 })): Promise<QueueDocument> {
  const listed = await store.list();
  const received = new Map<string, string>();
  for (const entry of fs.readdirSync(path.join(home, 'jobs'), { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.incoming-')) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(home, 'jobs', entry.name, 'job.json'), 'utf8')) as { receivedAt: string };
      received.set(entry.name, record.receivedAt);
    } catch { /* invalid jobs are omitted from the derived index */ }
  }
  const entries = listed.states.map(state => ({ id: state.id, state: state.state, revision: state.revision, receivedAt: received.get(state.id) ?? state.createdAt }));
  entries.sort(compareQueue);
  const document: QueueDocument = { contract: 'reel.agentqueue/v1', generatedAt: new Date().toISOString(), entries };
  const validation = validateDocument(document, 'agentqueue', queueFile(home));
  if (!validation.ok) throw new Error(`invalid queue: ${validation.issues.map(issue => issue.message).join('; ')}`);
  fs.mkdirSync(path.dirname(queueFile(home)), { recursive: true });
  writeFileAtomic(queueFile(home), `${JSON.stringify(document, null, 2)}\n`);
  return document;
}

export async function queueStatus(home: string, store = new JobStore({ home, lockWaitMs: 5000 })): Promise<QueueStatus> {
  const file = queueFile(home);
  if (!fs.existsSync(file)) return 'missing';
  let current: unknown;
  try { current = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return 'invalid'; }
  if (!validateDocument(current, 'agentqueue', file).ok) return 'invalid';
  const entries = (current as QueueDocument).entries;
  const listed = await store.list();
  if (listed.findings.length) return 'stale';
  const actual: Array<{ id: string; state: string; revision: number; receivedAt: string }> = [];
  for (const state of listed.states) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(home, 'jobs', state.id, 'job.json'), 'utf8')) as { receivedAt: string };
      actual.push({ id: state.id, state: state.state, revision: state.revision, receivedAt: record.receivedAt });
    } catch { return 'stale'; }
  }
  actual.sort(compareQueue);
  return JSON.stringify(entries) === JSON.stringify(actual) ? 'fresh' : 'stale';
}
