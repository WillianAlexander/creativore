import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { validateDocument } from '../src/contracts/registry.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const cli = path.join(root, 'dist/src/agent/cli.js');
const blender = path.join(root, '.tools', process.platform === 'win32' ? 'win/blender-4.5.17-windows-x64/blender.exe' : 'linux/blender-4.5.17-linux-x64/blender');
function invoke(args: string[], home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-')), extraEnv: NodeJS.ProcessEnv = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, REEL_AGENT_HOME: home, ...extraEnv } });
  return { ...result, home };
}
function tempHome(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-cli-')); }
function clean(home: string): void { fs.rmSync(home, { recursive: true, force: true }); }
function parseJson(stdout: string): any { return JSON.parse(stdout); }
function fixtureHash(): string {
  const hash = crypto.createHash('sha256'); const dir = path.join(root, 'tests/fixtures');
  const visit = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name); const relative = path.relative(dir, file).replaceAll(path.sep, '/');
      if (fs.statSync(file).isDirectory()) visit(file);
      else hash.update(relative).update(fs.readFileSync(file));
    }
  };
  visit(dir); return hash.digest('hex');
}

test('help, unknown commands, missing manifest and version use documented exit/output behavior', () => {
  const home = tempHome();
  try {
    const help = invoke(['help'], home); assert.equal(help.status, 0);
    for (const command of ['doctor', 'capabilities', 'job validate', 'version', 'help']) assert.ok(help.stdout.includes(command));
    assert.match(help.stdout, /Exit codes: 0.*1.*2/s);
    const unknown = invoke(['mystery'], home); assert.equal(unknown.status, 2); assert.match(unknown.stderr, /usage/i);
    const missing = invoke(['job', 'validate'], home); assert.equal(missing.status, 2);
    const version = invoke(['version'], home); assert.equal(version.status, 0); assert.equal(version.stdout.trim(), 'reel-agent 0.0.1');
  } finally { clean(home); }
});

test('job validate accepts valid jobs, reports invalid jobs and never writes', () => {
  const home = tempHome(); const before = fixtureHash();
  try {
    const valid = invoke(['job', 'validate', 'tests/fixtures/agent/job.json'], home); assert.equal(valid.status, 0, valid.stderr);
    const json = invoke(['job', 'validate', 'tests/fixtures/agent/job.json', '--json'], home); assert.equal(json.status, 0); assert.deepEqual(parseJson(json.stdout), { ok: true, issues: [] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-manifest-'));
    try {
      const extraFile = path.join(dir, 'extra.json');
      fs.writeFileSync(extraFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8')), command: 'bad' }));
      const extra = invoke(['job', 'validate', extraFile], home); assert.equal(extra.status, 1); assert.match(extra.stdout, /unknown property "command"/i);
      const mp4File = path.join(dir, 'mp4.json');
      fs.writeFileSync(mp4File, JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/agent/job.json'), 'utf8')), output: { format: 'mp4' } }));
      assert.equal(invoke(['job', 'validate', mp4File], home).status, 1);
      const invalidJson = path.join(dir, 'invalid.json'); fs.writeFileSync(invalidJson, '{');
      const invalid = invoke(['job', 'validate', invalidJson, '--json'], home);
      assert.equal(invalid.status, 1); assert.equal(parseJson(invalid.stdout).ok, false);
    } finally { clean(dir); }
    const unreadable = invoke(['job', 'validate', path.join(home, 'missing.json')], home); assert.equal(unreadable.status, 1);
    assert.equal(fs.readdirSync(home).length, 0); assert.equal(fixtureHash(), before);
  } finally { clean(home); }
});

test('doctor without verification emits a valid report without creating home', () => {
  const home = path.join(os.tmpdir(), `agent-cli-uncreated-${process.pid}-${Date.now()}`);
  try {
    const result = invoke(['doctor', '--json'], home);
    assert.ok([0, 1].includes(result.status ?? -1), result.stderr);
    const report = parseJson(result.stdout);
    assert.equal(validateDocument(report, 'agentcapabilities', 'doctor').ok, true);
    assert.equal(fs.existsSync(home), false);
  } finally { clean(home); }
});

test('doctor verification caches CPU report and capabilities reports fresh then stale state', { skip: !fs.existsSync(blender) ? 'packaged Blender unavailable' : false }, () => {
  const home = tempHome();
  try {
    const verified = invoke(['doctor', '--verify', '--json'], home); assert.equal(verified.status, 0, `${verified.stderr}\n${verified.stdout}`);
    const report = parseJson(verified.stdout); assert.equal(report.backends.cycles.CPU.status, 'verified');
    const saved = path.join(home, 'capabilities.json'); assert.equal(validateDocument(JSON.parse(fs.readFileSync(saved, 'utf8')), 'agentcapabilities', saved).ok, true);
    const cached = invoke(['doctor'], home); assert.equal(cached.status, 0); assert.match(cached.stdout, /cached, verified at/i);
    const fresh = invoke(['capabilities', '--json'], home); assert.equal(fresh.status, 0); assert.match(fresh.stdout, /"fresh"\s*:\s*true/);
    report.fingerprint = '0'.repeat(64); fs.writeFileSync(saved, JSON.stringify(report));
    const stale = invoke(['capabilities'], home); assert.equal(stale.status, 0); assert.match(stale.stdout, /stale/i);
  } finally { clean(home); }
});

test('capabilities without a report fails and invalid configured Blender is diagnosed missing', () => {
  const home = tempHome();
  try {
    assert.equal(invoke(['capabilities'], home).status, 1);
    const missing = invoke(['doctor', '--json'], home, { REEL_AGENT_BLENDER: path.join(home, 'does-not-exist') });
    assert.equal(missing.status, 1); assert.equal(parseJson(missing.stdout).blender.status, 'missing');
  } finally { clean(home); }
});
