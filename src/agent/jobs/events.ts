import crypto from 'node:crypto';
import fs from 'node:fs';
import { validateDocument } from '../../contracts/registry.js';
import { AgentError } from '../errors.js';
import type { JobStateName, TransitionActor } from './states.js';

export interface JobClaim {
  kind: 'validation';
  instanceId: string;
  pid: number;
  hostname: string;
  platform: string;
  processStart: string | null;
  at: string;
}
export interface JobExecution {
  leaseId: string;
  executionId: string;
  attempt: number;
  startedAt: string;
  artifactsSha256: string | null;
}
export interface JobEvent {
  contract: 'reel.agentjobevent/v1';
  seq: number;
  at: string;
  op: 'received' | 'transition' | 'recovered';
  from: JobStateName | null;
  to: JobStateName;
  revision: number;
  actor: { instanceId: string; pid: number; source: 'local-cli' | 'remote' | 'recover' | 'executor' };
  requestId: string | null;
  reason: string | null;
  prev: string;
  claim: JobClaim | null;
  execution?: JobExecution | null;
  error: { code: string; message: string; issues?: unknown[] } | null;
}
export interface EventRead {
  events: JobEvent[];
  lines: string[];
  tail: 'clean' | 'missing-newline' | 'incomplete';
  chain: { ok: boolean; brokenAt?: number };
}

export function lineHash(lineBytes: string | Buffer): string {
  return crypto.createHash('sha256').update(lineBytes).digest('hex');
}

export function buildEvent(event: JobEvent): string {
  const validation = validateDocument(event, 'agentjobevent', 'events.jsonl');
  if (!validation.ok) throw new AgentError('MANIFEST_INVALID', `invalid job event: ${validation.issues.map(issue => issue.message).join('; ')}`);
  const line = JSON.stringify(event);
  if (Buffer.byteLength(line, 'utf8') >= 4096) throw new AgentError('MANIFEST_INVALID', 'job event line must be under 4 KB');
  return line;
}

export function readEvents(file: string): EventRead {
  const bytes = fs.readFileSync(file);
  const text = bytes.toString('utf8');
  const terminated = text.endsWith('\n');
  const raw = text.split('\n');
  if (terminated) raw.pop();
  const lines = raw.filter((line, index) => line.length > 0 || index < raw.length - 1);
  const events: JobEvent[] = [];
  let tail: EventRead['tail'] = terminated || bytes.length === 0 ? 'clean' : 'incomplete';
  let chain: EventRead['chain'] = { ok: true };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    let event: JobEvent;
    try {
      event = JSON.parse(line) as JobEvent;
      if (!validateDocument(event, 'agentjobevent', file).ok) throw new Error('invalid event schema');
    } catch {
      if (i === lines.length - 1 && !terminated) { tail = 'incomplete'; break; }
      chain = { ok: false, brokenAt: i + 1 };
      break;
    }
    if (i === lines.length - 1 && !terminated) tail = 'missing-newline';
    const expectedPrev = i === 0 ? '0'.repeat(64) : lineHash(lines[i - 1]!);
    const previous = events[i - 1];
    if (event.seq !== i + 1 || event.revision !== i + 1 || event.prev !== expectedPrev || (previous && event.revision !== previous.revision + 1)) {
      chain = { ok: false, brokenAt: event.seq };
      break;
    }
    events.push(event);
  }
  return { events, lines, tail, chain };
}
