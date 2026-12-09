import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildCapabilities,
  fingerprint,
  loadCachedCapabilities,
  saveCapabilities,
} from '../src/agent/capabilities.js';
import { validateDocument } from '../src/contracts/registry.js';
import type { HardwareFacts } from '../src/agent/hardware/detect.js';
import type { BlenderFacts } from '../src/agent/blender/diagnose.js';

const hardware: HardwareFacts = {
  host: { status: 'ok', platform: 'linux', arch: 'x64', release: 'release-a', wsl: false, container: false },
  cpu: { status: 'ok', model: 'CPU', logical: 4, cgroupCpus: 2 },
  memory: { status: 'ok', totalMb: 8000, freeMb: 1000, cgroupLimitMb: 6000 },
  disk: { status: 'ok', path: '/tmp', freeMb: 100, totalMb: 200 },
  gpus: {
    status: 'ok',
    items: [{
      vendor: 'Intel', vendorId: '0x8086', deviceId: '0x9bc5',
      name: 'Intel UHD Graphics 630', vramMb: null, driver: 'driver-a', source: 'drm',
    }],
    sources: { drm: 'ok' },
  },
};
const blender: BlenderFacts = {
  status: 'ok', path: '/blender', size: 10, mtimeMs: 2,
  version: '4.5.17', hash: 'abc', python: '3.11', requires: '>=4.5.0 <4.6.0',
};

function changedFingerprint(
  changeHardware: (facts: HardwareFacts) => HardwareFacts = facts => facts,
  changeBlender: (facts: BlenderFacts) => BlenderFacts = facts => facts,
): void {
  assert.notEqual(
    fingerprint(changeHardware(hardware), changeBlender(blender)),
    fingerprint(hardware, blender),
  );
}

test('fingerprint changes for Blender binary identity and version facts', () => {
  changedFingerprint(undefined, facts => ({ ...facts, size: facts.size! + 1 }));
  changedFingerprint(undefined, facts => ({ ...facts, version: '4.5.18' }));
  changedFingerprint(undefined, facts => ({ ...facts, hash: 'different' }));
  changedFingerprint(undefined, facts => ({ ...facts, path: '/other/blender' }));
  changedFingerprint(undefined, facts => ({ ...facts, mtimeMs: facts.mtimeMs! + 1 }));
});

test('fingerprint changes for GPU identity and relevant host facts', () => {
  changedFingerprint(facts => ({
    ...facts,
    gpus: { ...facts.gpus, items: [{ ...facts.gpus.items[0]!, driver: 'driver-b' }] },
  }));
  changedFingerprint(facts => ({ ...facts, gpus: { ...facts.gpus, items: [] } }));
  changedFingerprint(facts => ({
    ...facts,
    gpus: { ...facts.gpus, items: [...facts.gpus.items, { ...facts.gpus.items[0]!, name: 'Second GPU' }] },
  }));
  changedFingerprint(facts => ({ ...facts, cpu: { ...facts.cpu, model: 'Different CPU' } }));
  changedFingerprint(facts => ({ ...facts, cpu: { ...facts.cpu, logical: 8 } }));
  changedFingerprint(facts => ({ ...facts, cpu: { ...facts.cpu, cgroupCpus: 1 } }));
  changedFingerprint(facts => ({ ...facts, memory: { ...facts.memory, totalMb: 9000 } }));
  changedFingerprint(facts => ({ ...facts, memory: { ...facts.memory, cgroupLimitMb: 5000 } }));
  changedFingerprint(facts => ({ ...facts, host: { ...facts.host, release: 'release-b' } }));
});

test('fingerprint sorts GPU facts and excludes free memory and disk space', () => {
  const secondGpu = { ...hardware.gpus.items[0]!, name: 'Second GPU' };
  const twoGpus = { ...hardware, gpus: { ...hardware.gpus, items: [hardware.gpus.items[0]!, secondGpu] } };
  const reversedGpus = { ...twoGpus, gpus: { ...twoGpus.gpus, items: [...twoGpus.gpus.items].reverse() } };
  assert.equal(fingerprint(twoGpus, blender), fingerprint(reversedGpus, blender));

  const changedVolatileFacts = {
    ...hardware,
    memory: { ...hardware.memory, freeMb: 10 },
    disk: { ...hardware.disk, freeMb: 1 },
  };
  assert.equal(fingerprint(hardware, blender), fingerprint(changedVolatileFacts, blender));
});

test('capabilities document reports GPU verification independently from usability', () => {
  const cycles = {
    CPU: { status: 'verified', devices: ['CPU'], ms: 5, error: null },
    CUDA: { status: 'failed', devices: ['GPU'], ms: null, error: 'cuda failed' },
    OPTIX: { status: 'unlisted', devices: [], ms: null, error: null },
  };
  const eevee = { exploratory: true, status: 'failed', glRenderer: null, software: null, ms: null, error: 'eevee failed' };
  const doc = buildCapabilities(hardware, blender, cycles, eevee);
  assert.equal(validateDocument(doc, 'agentcapabilities', 'test').ok, true);
  assert.equal(doc.verdict.usable, true);
  assert.deepEqual(doc.verdict.gpuVerified, []);
  assert.ok(doc.verdict.notes.some((note: string) => note.includes('cuda failed')));
  assert.ok(doc.verdict.notes.some((note: string) => note.includes('Intel UHD Graphics 630')));

  const gpuVerified = buildCapabilities(hardware, blender, {
    ...cycles,
    ONEAPI: { status: 'verified', devices: ['Intel GPU'], ms: 10, error: null },
  }, eevee);
  assert.deepEqual(gpuVerified.verdict.gpuVerified, ['ONEAPI']);
  assert.equal(gpuVerified.verdict.usable, true);

  const cpuFailed = buildCapabilities(hardware, blender, {
    ...cycles,
    CPU: { status: 'failed', devices: ['CPU'], ms: null, error: 'CPU failed' },
  }, eevee);
  assert.equal(cpuFailed.verdict.usable, false);
});

test('capabilities cache is fresh, stale, and rejects invalid reports', () => {
  const cycles = {
    CPU: { status: 'verified', devices: ['CPU'], ms: 5, error: null },
  };
  const eevee = { exploratory: true, status: 'skipped', glRenderer: null, software: null, ms: null, error: null };
  const doc = buildCapabilities(hardware, blender, cycles, eevee);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cache-'));
  try {
    saveCapabilities(home, doc);
    assert.deepEqual(loadCachedCapabilities(home, doc.fingerprint), { doc, fresh: true });
    const stale = loadCachedCapabilities(home, '0'.repeat(64));
    assert.equal(stale?.fresh, false);
    assert.deepEqual(stale?.doc, doc);

    fs.writeFileSync(path.join(home, 'capabilities.json'), 'not-json');
    assert.equal(loadCachedCapabilities(home, doc.fingerprint), null);
    fs.writeFileSync(path.join(home, 'capabilities.json'), JSON.stringify({ contract: 'invalid' }));
    assert.equal(loadCachedCapabilities(home, doc.fingerprint), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('saving atomically replaces existing capabilities without leaving temporary files', () => {
  const doc = buildCapabilities(hardware, blender, {
    CPU: { status: 'verified', devices: ['CPU'], ms: 5, error: null },
  }, { exploratory: true, status: 'skipped', glRenderer: null, software: null, ms: null, error: null });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cache-save-'));
  try {
    fs.writeFileSync(path.join(home, 'capabilities.json'), 'old report');
    saveCapabilities(home, doc);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'capabilities.json'), 'utf8')), doc);
    assert.deepEqual(fs.readdirSync(home), ['capabilities.json']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
