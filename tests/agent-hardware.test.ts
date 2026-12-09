import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseCimVideoControllers, parseCgroupCpuMax, parseCgroupMemoryMax, parseDrmCards, parseLspci, parseNvidiaSmi, vendorName } from '../src/agent/hardware/parse.js';
import { detectHardware } from '../src/agent/hardware/detect.js';
import { validateDocument } from '../src/contracts/registry.js';

const fixtures = path.resolve(import.meta.dirname, '../../tests/fixtures/agent/hardware');
const fixture = (name: string): string => fs.readFileSync(path.join(fixtures, name), 'utf8');
test('parses CIM single and multiple controllers, including null and capped AdapterRAM', () => {
  const one = parseCimVideoControllers(fixture('cim-single.json'));
  assert.equal(one.length, 1); assert.equal(one[0]?.vendorId, '0x10de'); assert.equal(one[0]?.deviceId, '0x2504');
  assert.equal(one[0]?.vramMb, 8192); assert.equal(one[0]?.source, 'cim');
  const pair = parseCimVideoControllers(fixture('cim-array.json'));
  assert.equal(pair.length, 2); assert.equal(pair[0]?.vendor, 'Intel'); assert.equal(pair[0]?.deviceId, '0x9bc5');
  assert.equal(pair[1]?.vramMb, null);
  assert.equal(parseCimVideoControllers('{"Name":"capped","AdapterRAM":4294967295,"PNPDeviceID":"VEN_1414&DEV_008C"}')[0]?.vramMb, 4294967295 / 1048576);
  assert.deepEqual(parseCimVideoControllers('garbage'), []);
});
test('parses nvidia-smi records and rejects empty or malformed input safely', () => {
  const gpus = parseNvidiaSmi(fixture('nvidia-smi.csv'));
  assert.equal(gpus.length, 2); assert.equal(gpus[0]?.deviceId, '0x2504'); assert.equal(gpus[0]?.vramMb, 12288);
  assert.equal(gpus[0]?.source, 'nvidia-smi'); assert.deepEqual(parseNvidiaSmi(''), []);
});
test('parses temporary DRM sysfs entries and tolerates a card without device files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-drm-'));
  try {
    const device = path.join(root, 'card0/device'); fs.mkdirSync(device, { recursive: true });
    fs.writeFileSync(path.join(device, 'vendor'), '0x10de\n'); fs.writeFileSync(path.join(device, 'device'), '0x2204\n');
    fs.writeFileSync(path.join(device, 'uevent'), 'DRIVER=nouveau\n'); fs.mkdirSync(path.join(root, 'card1'));
    const entries = ['card0', 'card1'].map(card => {
      const dir = path.join(root, card, 'device');
      try { return { card, vendor: fs.readFileSync(path.join(dir, 'vendor'), 'utf8'), device: fs.readFileSync(path.join(dir, 'device'), 'utf8'), uevent: fs.readFileSync(path.join(dir, 'uevent'), 'utf8') }; }
      catch { return { card }; }
    });
    const gpus = parseDrmCards(entries); assert.equal(gpus.length, 1); assert.equal(gpus[0]?.driver, 'nouveau'); assert.equal(gpus[0]?.deviceId, '0x2204');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
test('parses lspci display devices, cgroup limits, and vendor names without throwing', () => {
  const cards = parseLspci(fixture('lspci.txt')); assert.equal(cards.length, 2); assert.equal(cards[0]?.vendorId, '0x8086'); assert.equal(cards[1]?.deviceId, '0x1f08');
  assert.equal(parseCgroupMemoryMax('max'), null); assert.equal(parseCgroupMemoryMax('1048576'), 1); assert.equal(parseCgroupMemoryMax('oops'), null);
  assert.equal(parseCgroupCpuMax('max 100000'), null); assert.equal(parseCgroupCpuMax('200000 100000'), 2); assert.equal(parseCgroupCpuMax('x y'), null);
  assert.equal(vendorName('0x10de'), 'NVIDIA'); assert.equal(vendorName('0x1002'), 'AMD'); assert.equal(vendorName('0x8086'), 'Intel');
  assert.equal(vendorName('0x1414'), 'Microsoft'); assert.equal(vendorName('0x9999'), 'unknown');
});
test('detects hardware tolerantly and emits schema-valid, privacy-safe facts', async () => {
  const missing = async (command: string) => ({ command, args: [], cwd: '.', executable: null, exitCode: null, signal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, durationMs: 0, timedOut: false, aborted: false, spawnError: { code: 'ENOENT', message: 'missing' }, ok: false });
  const fakeFs = { readFileSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }, existsSync: () => false, readdirSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }, statfsSync: () => { throw new Error('no disk'); }, statSync: () => { throw new Error('no stat'); } };
  const injected = await detectHardware({ platform: 'win32', env: {}, homeForDisk: os.tmpdir(), runProcess: missing, fs: fakeFs as any });
  assert.equal(injected.gpus.status, 'unknown'); assert.ok(Object.values(injected.gpus.sources).includes('unknown'));
  assert.equal(injected.gpus.sources.cim, 'unknown');
  assert.equal(injected.gpus.reason, 'no GPU source could be read');
  const denied = await detectHardware({ platform: 'linux', env: {}, homeForDisk: os.tmpdir(), runProcess: missing, fs: fakeFs as any });
  assert.equal(denied.memory.cgroupLimitMb, null); assert.equal(denied.cpu.cgroupCpus, null);
  const tools = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-tools-'));
  try {
    fs.writeFileSync(path.join(tools, process.platform === 'win32' ? 'nvidia-smi.exe' : 'nvidia-smi'), '');
    const unavailable = await detectHardware({ platform: 'linux', env: { PATH: tools }, homeForDisk: tools, runProcess: missing, fs: fakeFs as any });
    assert.equal(unavailable.gpus.status, 'unknown'); assert.equal(unavailable.gpus.sources['nvidia-smi'], 'unknown');
  } finally { fs.rmSync(tools, { recursive: true, force: true }); }
  const real = await detectHardware({ homeForDisk: os.homedir() });
  const doc = { contract: 'reel.agentcapabilities/v1', agent: { version: 'x' }, generatedAt: new Date().toISOString(), verifiedAt: null, fingerprint: 'a'.repeat(64), fingerprintParts: {}, ...real,
    blender: { status: 'missing', path: null, version: null, hash: null, python: null, requires: null },
    backends: { cycles: { CPU: { status: 'skipped', devices: [], ms: null, error: null } }, eevee: { exploratory: true, status: 'skipped', glRenderer: null, software: null, ms: null, error: null } }, verdict: { usable: false, gpuVerified: [], notes: [] } };
  assert.equal(validateDocument(doc, 'agentcapabilities', 'x').ok, true);
  const json = JSON.stringify(real); console.log('REAL_HARDWARE ' + json); assert.ok(!json.includes(os.hostname())); assert.ok(!json.includes(os.userInfo().username));
});
