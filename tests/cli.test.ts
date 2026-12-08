// CLI tests through the public interface: the compiled `reel` entry point run as a separate process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runProcess } from '../src/process/runner.js';

const NODE = process.execPath;
const CLI = path.resolve(import.meta.dirname, '..', 'src', 'cli', 'reel.js');
const REPO_CONFIG = path.resolve(import.meta.dirname, '..', '..', 'engine.config.json');

test('--version prints the engine version', async () => {
  const r = await runProcess(NODE, [CLI, '--version']);
  assert.equal(r.exitCode, 0);
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('unknown command exits 2 with a JSON error under --json', async () => {
  const r = await runProcess(NODE, [CLI, 'render', '--json']);
  assert.equal(r.exitCode, 2);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, false);
  assert.equal(j.error.code, 'USAGE');
});

test('doctor --json reports a missing library as a failed check and exits 1', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-cli-'));
  try {
    const cfg = JSON.parse(fs.readFileSync(REPO_CONFIG, 'utf8'));
    cfg.lemo.path = path.join(d, 'no-lemo-here');
    fs.writeFileSync(path.join(d, 'engine.config.json'), JSON.stringify(cfg));
    const r = await runProcess(NODE, [CLI, 'doctor', '--json', '--config', path.join(d, 'engine.config.json')], { timeoutMs: 120_000 });
    assert.equal(r.exitCode, 1, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.engine.name, 'reel-engine');
    const ids = report.checks.map((c: { id: string }) => c.id);
    for (const id of ['node', 'ffmpeg', 'ffprobe', 'python', 'lemo', 'lemo-venv', 'chromium', 'model-kokoro', 'model-whisper', 'disk']) assert.ok(ids.includes(id), `missing check ${id}`);
    const lemo = report.checks.find((c: { id: string }) => c.id === 'lemo');
    assert.equal(lemo.status, 'fail');
    const node = report.checks.find((c: { id: string }) => c.id === 'node');
    assert.equal(node.status, 'ok');
    const total = Object.values(report.summary as Record<string, number>).reduce((a, b) => a + b, 0);
    assert.equal(total, report.checks.length);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const FIX = path.resolve(import.meta.dirname, '..', '..', 'tests', 'fixtures');

test('validate --json: valid fixture exits 0 with a report', async () => {
  const r = await runProcess(NODE, [CLI, 'validate', path.join(FIX, 'projects', 'explainer-demo'), '--templates', path.join(FIX, 'templates'), '--json']);
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.summary.errors, 0);
  assert.equal(report.project.id, 'explainer-demo');
});

test('validate: invalid project exits 1 and lists the issue', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-cli-val-'));
  try {
    fs.cpSync(path.join(FIX, 'projects', 'minimal'), d, { recursive: true });
    const scenes = JSON.parse(fs.readFileSync(path.join(d, 'scenes.json'), 'utf8'));
    scenes.scenes[0].template = 'explainer.nope';
    fs.writeFileSync(path.join(d, 'scenes.json'), JSON.stringify(scenes));
    const r = await runProcess(NODE, [CLI, 'validate', d, '--templates', path.join(FIX, 'templates')]);
    assert.equal(r.exitCode, 1);
    assert.match(r.stdout, /TEMPLATE_UNKNOWN/);
    assert.match(r.stdout, /INVALID/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('validate without a project exits 2', async () => {
  const r = await runProcess(NODE, [CLI, 'validate', '--json']);
  assert.equal(r.exitCode, 2);
  assert.equal(JSON.parse(r.stdout).error.code, 'USAGE');
});

test('doctor with a broken config exits 2', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-cli-bad-'));
  try {
    fs.writeFileSync(path.join(d, 'engine.config.json'), '{ not json');
    const r = await runProcess(NODE, [CLI, 'doctor', '--json', '--config', path.join(d, 'engine.config.json')]);
    assert.equal(r.exitCode, 2);
    assert.equal(JSON.parse(r.stdout).error.code, 'CONFIG_INVALID');
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
