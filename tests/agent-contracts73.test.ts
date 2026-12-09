import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CONTRACTS, validateDocument } from '../src/contracts/registry.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { AgentError } from '../src/agent/errors.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const fixture = (name: string): any => JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/v73', name), 'utf8'));
const kinds = ['agentlease', 'agentprogress', 'agentattempt', 'agentartifacts'] as const;
const files = ['agent-lease.schema.json', 'agent-progress.schema.json', 'agent-attempt.schema.json', 'agent-artifacts.schema.json'];

test('7.3 contracts validate fixtures, stay closed, and reject targeted invalid values', () => {
  const examples = [fixture('lease.json'), fixture('progress.json'), fixture('attempt.json'), fixture('artifacts.json')];
  examples.forEach((doc, index) => {
    const kind = kinds[index]!;
    assert.equal(validateDocument(doc, kind, `${kind}.json`).ok, true, kind);
    assert.equal(CONTRACTS[kind].schemaFile(1), `v1/${files[index]}`);
    assert.equal(validateDocument({ ...doc, unexpected: true }, kind, `${kind}.json`).ok, false, `${kind} is closed`);
  });
  const lease = structuredClone(examples[0]); delete lease.executor.processStart;
  assert.equal(validateDocument(lease, 'agentlease', 'lease.json').ok, false);
  const progress = structuredClone(examples[1]); progress.completedFrames = -1;
  assert.equal(validateDocument(progress, 'agentprogress', 'progress.json').ok, false);
  const attempt = structuredClone(examples[2]); attempt.identity.backend = 'OPTIX';
  assert.equal(validateDocument(attempt, 'agentattempt', 'attempt.json').ok, false);
  const artifacts = structuredClone(examples[3]); artifacts.frames[0].sha256 = 'bad';
  assert.equal(validateDocument(artifacts, 'agentartifacts', 'artifacts.json').ok, false);
});

test('7.2 state, event and config fixtures remain valid with optional 7.3 additions', () => {
  const old = path.join(root, 'tests/fixtures/agent/v72');
  for (const [file, kind] of [['jobstate.json', 'agentjobstate'], ['jobevent.json', 'agentjobevent']] as const) {
    assert.equal(validateDocument(JSON.parse(fs.readFileSync(path.join(old, file), 'utf8')), kind, file).ok, true);
  }
  const state = JSON.parse(fs.readFileSync(path.join(old, 'jobstate.json'), 'utf8'));
  state.state = 'running';
  state.execution = { leaseId: 'lease-id', executionId: 'execution-id', attempt: 1, startedAt: '2026-01-01T00:00:00.000Z', artifactsSha256: null };
  assert.equal(validateDocument(state, 'agentjobstate', 'state.json').ok, true);
  const event = JSON.parse(fs.readFileSync(path.join(old, 'jobevent.json'), 'utf8'));
  event.actor.source = 'executor'; event.execution = state.execution;
  assert.equal(validateDocument(event, 'agentjobevent', 'event.json').ok, true);

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config73-'));
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'agent.config.json'), 'utf8'));
    delete config.executor;
    fs.writeFileSync(path.join(temp, 'agent.config.json'), JSON.stringify(config));
    assert.deepEqual(loadAgentConfig({ repoRoot: temp, env: {}, platform: process.platform }).executor, { threads: 0, stallSec: 900, pollMs: 1000, keepWorkOnSuccess: false, monitorRam: false });
    config.executor = { threads: 0, stallSec: 0, pollMs: 1000, keepWorkOnSuccess: false, monitorRam: false };
    fs.writeFileSync(path.join(temp, 'agent.config.json'), JSON.stringify(config));
    assert.throws(() => loadAgentConfig({ repoRoot: temp, env: {}, platform: process.platform }), (e: unknown) => e instanceof AgentError && e.code === 'CONFIG_INVALID');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
