import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentError } from '../src/agent/errors.js';
import { JobStateName, TRANSITIONS, checkTransition } from '../src/agent/jobs/states.js';

const states: JobStateName[] = ['queued', 'validating', 'ready', 'running', 'cancelling', 'cancelled', 'interrupted', 'succeeded', 'failed'];

test('phase gates every 7.3 transition row while 7.3 accepts them', () => {
  for (const row of TRANSITIONS) {
    if (row.since === '7.2') {
      assert.deepEqual(checkTransition(row.from, row.to, row.actor, { phase: '7.2' }), { ok: true });
      assert.deepEqual(checkTransition(row.from, row.to, row.actor, { phase: '7.3' }), { ok: true });
    } else {
      assert.throws(() => checkTransition(row.from, row.to, row.actor, { phase: '7.2' }), (error: unknown) => error instanceof AgentError && error.code === 'ILLEGAL_TRANSITION' && error.message === 'not available before 7.3');
      assert.deepEqual(checkTransition(row.from, row.to, row.actor, { phase: '7.3' }), { ok: true });
    }
  }
  for (const [from, to, actor] of [['interrupted', 'cancelled', 'cancel'], ['cancelling', 'cancelled', 'executor']] as const) {
    assert.throws(() => checkTransition(from, to, actor, { phase: '7.2' }), { code: 'ILLEGAL_TRANSITION' });
    assert.deepEqual(checkTransition(from, to, actor, { phase: '7.3' }), { ok: true });
  }
});

test('illegal transition pairs are refused', () => {
  for (const [from, to] of [['queued', 'ready'], ['ready', 'queued'], ['validating', 'running'], ['validating', 'cancelled'], ['running', 'cancelled']] as const) {
    assert.throws(() => checkTransition(from, to, 'coordinator', { phase: '7.3' }), (error: unknown) => error instanceof AgentError && error.code === 'ILLEGAL_TRANSITION');
  }
});

test('terminal states cannot transition', () => {
  for (const state of ['succeeded', 'failed', 'cancelled'] as const) {
    for (const to of states) {
      assert.throws(() => checkTransition(state, to, 'coordinator', { phase: '7.3' }), (error: unknown) => error instanceof AgentError && error.code === 'JOB_TERMINAL');
    }
  }
});
