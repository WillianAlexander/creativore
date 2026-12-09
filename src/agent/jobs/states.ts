import { AgentError } from '../errors.js';

export type JobStateName = 'queued' | 'validating' | 'ready' | 'running' | 'cancelling' | 'cancelled' | 'interrupted' | 'succeeded' | 'failed';
export type TransitionActor = 'receive' | 'coordinator' | 'cancel' | 'recover' | 'executor' | 'resume';
export type JobPhase = '7.2' | '7.3';
export const CURRENT_PHASE: JobPhase = '7.3';

export const TERMINAL = new Set<JobStateName>(['succeeded', 'failed', 'cancelled']);

export interface Transition {
  from: JobStateName | null;
  to: JobStateName;
  actor: TransitionActor;
  since: JobPhase;
}

export const TRANSITIONS: Transition[] = [
  { from: null, to: 'queued', actor: 'receive', since: '7.2' },
  { from: 'queued', to: 'validating', actor: 'coordinator', since: '7.2' },
  { from: 'queued', to: 'cancelled', actor: 'cancel', since: '7.2' },
  { from: 'validating', to: 'ready', actor: 'coordinator', since: '7.2' },
  { from: 'validating', to: 'failed', actor: 'coordinator', since: '7.2' },
  { from: 'validating', to: 'cancelling', actor: 'cancel', since: '7.2' },
  { from: 'validating', to: 'queued', actor: 'recover', since: '7.2' },
  { from: 'cancelling', to: 'cancelled', actor: 'coordinator', since: '7.2' },
  { from: 'cancelling', to: 'cancelled', actor: 'recover', since: '7.2' },
  { from: 'ready', to: 'cancelled', actor: 'cancel', since: '7.2' },
  { from: 'ready', to: 'running', actor: 'executor', since: '7.3' },
  { from: 'running', to: 'succeeded', actor: 'executor', since: '7.3' },
  { from: 'running', to: 'failed', actor: 'executor', since: '7.3' },
  { from: 'running', to: 'interrupted', actor: 'executor', since: '7.3' },
  { from: 'running', to: 'cancelling', actor: 'cancel', since: '7.3' },
  { from: 'running', to: 'interrupted', actor: 'recover', since: '7.3' },
  { from: 'interrupted', to: 'ready', actor: 'resume', since: '7.3' },
  { from: 'interrupted', to: 'failed', actor: 'resume', since: '7.3' },
  { from: 'interrupted', to: 'cancelled', actor: 'cancel', since: '7.3' },
  { from: 'cancelling', to: 'cancelled', actor: 'executor', since: '7.3' },
];

export function checkTransition(from: JobStateName | null, to: JobStateName, actor: TransitionActor, options: { phase: JobPhase }): { ok: true } {
  if (from !== null && TERMINAL.has(from)) throw new AgentError('JOB_TERMINAL', `job in terminal state ${from} cannot transition`);
  const row = TRANSITIONS.find(item => item.from === from && item.to === to && item.actor === actor);
  if (!row) throw new AgentError('ILLEGAL_TRANSITION', `transition ${from ?? 'new'} → ${to} by ${actor} is not allowed`);
  if (row.since === '7.3' && options.phase === '7.2') throw new AgentError('ILLEGAL_TRANSITION', 'not available before 7.3');
  return { ok: true };
}
