import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CONTRACTS, validateDocument } from '../src/contracts/registry.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { AgentError } from '../src/agent/errors.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const kinds = ['agentjobrecord', 'agentjobstate', 'agentjobevent', 'agentqueue', 'agentlock', 'agentcoordinator'] as const;
const schemaFiles = ['agent-jobrecord.schema.json', 'agent-jobstate.schema.json', 'agent-jobevent.schema.json', 'agent-queue.schema.json', 'agent-lock.schema.json', 'agent-coordinator.schema.json'];
const fixture = (name: string): any => JSON.parse(fs.readFileSync(path.join(root, 'tests', 'fixtures', 'agent', 'v72', name), 'utf8'));
const cases: Record<typeof kinds[number], { valid: any; targeted: (doc: any) => void }> = {
  agentjobrecord: { valid: fixture('jobrecord.json'), targeted: d => d.manifest.output.format = 'mp4' },
  agentjobstate: { valid: fixture('jobstate.json'), targeted: d => d.state = 'unknown' },
  agentjobevent: { valid: fixture('jobevent.json'), targeted: d => d.op = 'unknown' },
  agentqueue: { valid: fixture('queue.json'), targeted: d => d.entries[0].state = 'unknown' },
  agentlock: { valid: fixture('lock.json'), targeted: d => d.kind = 'execution' },
  agentcoordinator: { valid: fixture('coordinator.json'), targeted: d => d.counts.queued = -1 },
};

test('7.2 schemas validate fixtures, reject unknown properties and targeted invalid fields', () => {
  kinds.forEach((kind, index) => {
    assert.equal(validateDocument(cases[kind].valid, kind, `${kind}.json`).ok, true, kind);
    const unknown = structuredClone(cases[kind].valid); unknown.unexpected = true;
    assert.equal(validateDocument(unknown, kind, `${kind}.json`).ok, false, `${kind} closed schema`);
    const invalid = structuredClone(cases[kind].valid); cases[kind].targeted(invalid);
    assert.equal(validateDocument(invalid, kind, `${kind}.json`).ok, false, `${kind} targeted rejection`);
    assert.equal(CONTRACTS[kind].schemaFile(1), `v1/${schemaFiles[index]}`);
  });
  const invalidClaim = structuredClone(cases.agentjobstate.valid); invalidClaim.claim.pid = undefined;
  assert.equal(validateDocument(invalidClaim, 'agentjobstate', 'state.json').ok, false);
  for (const [kind, spec] of Object.entries(CONTRACTS)) {
    if (kinds.includes(kind as typeof kinds[number]) || ['agentlease', 'agentprogress', 'agentattempt', 'agentartifacts'].includes(kind)) continue;
    assert.deepEqual(spec.supported, [1]);
  }
  // kinds added after 7.3 (the clip module) are not part of the set this increment had to preserve
  const oldKinds = Object.keys(CONTRACTS).filter(kind => !kinds.includes(kind as typeof kinds[number]) && !['agentlease', 'agentprogress', 'agentattempt', 'agentartifacts', 'clip', 'script'].includes(kind));
  assert.equal(oldKinds.length, 18);
});

test('job record manifest is validated via the registered agent-job schema reference', () => {
  const doc = structuredClone(cases.agentjobrecord.valid); doc.manifest.output.format = 'mp4';
  assert.equal(validateDocument(doc, 'agentjobrecord', 'job.json').ok, false);
});

test('agent coordinator config defaults are applied and invalid lock wait is rejected', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-config72-'));
  try {
    const config = JSON.parse(fs.readFileSync(path.join(root, 'agent.config.json'), 'utf8'));
    delete config.coordinator;
    fs.writeFileSync(path.join(temp, 'agent.config.json'), JSON.stringify(config));
    const loaded = loadAgentConfig({ repoRoot: temp, env: {}, platform: process.platform });
    assert.deepEqual(loaded.coordinator, { lockWaitMs: 5000, maxManifestBytes: 1048576 });
    config.coordinator = { lockWaitMs: -1, maxManifestBytes: 1024 };
    fs.writeFileSync(path.join(temp, 'agent.config.json'), JSON.stringify(config));
    assert.throws(() => loadAgentConfig({ repoRoot: temp, env: {}, platform: process.platform }), (e: unknown) => e instanceof AgentError && e.code === 'CONFIG_INVALID');
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
