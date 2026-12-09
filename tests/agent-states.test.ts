import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentError } from '../src/agent/errors.js';
import { JobStateName, TRANSITIONS, checkTransition } from '../src/agent/jobs/states.js';

const states: JobStateName[] = ['queued', 'validating', 'ready', 'running', 'cancelling', 'cancelled', 'interrupted', 'succeeded', 'failed'];

test('phase 7.2 accepts every eligible transition table row and gates 7.3 rows', () => {
  for (const row of TRANSITIONS) {
    if (row.since === '7.2') assert.deepEqual(checkTransition(row.from, row.to, row.actor, { phase: '7.2' }), { ok: true });
    else assert.throws(() => checkTransition(row.from, row.to, row.actor, { phase: '7.2' }), (error: unknown) => error instanceof AgentError && error.code === 'ILLEGAL_TRANSITION' && error.message === 'not available before 7.3');
  }
});

test('illegal transition pairs are refused', () => {
  for (const [from, to] of [['queued', 'ready'], ['ready', 'queued'], ['validating', 'running'], ['validating', 'cancelled']] as const) {
    assert.throws(() => checkTransition(from, to, 'coordinator', { phase: '7.2' }), (error: unknown) => error instanceof AgentError && error.code === 'ILLEGAL_TRANSITION');
  }
});

test('terminal states cannot transition', () => {
  for (const state of ['succeeded', 'failed', 'cancelled'] as const) {
    for (const to of states) {
      assert.throws(() => checkTransition(state, to, 'coordinator', { phase: '7.2' }), (error: unknown) => error instanceof AgentError && error.code === 'JOB_TERMINAL');
    }
  }
});
