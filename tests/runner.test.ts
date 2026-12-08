// Process runner contract tests. Every child is `node -e <script>` (process.execPath), so they run the same on Windows and Linux.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runChecked, runProcess } from '../src/process/runner.js';
import { EngineError } from '../src/shared/errors.js';

const NODE = process.execPath;
const js = (code: string): string[] => ['-e', code];

test('captures stdout, stderr and exit code 0', async () => {
  const r = await runProcess(NODE, js('process.stdout.write("hello"); process.stderr.write("warn")'));
  assert.equal(r.ok, true);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, 'hello');
  assert.equal(r.stderr, 'warn');
  assert.equal(r.timedOut, false);
  assert.equal(r.spawnError, null);
  assert.equal(r.executable, NODE);
  assert.ok(r.durationMs >= 0);
});

test('reports a non-zero exit code without throwing', async () => {
  const r = await runProcess(NODE, js('console.error("boom"); process.exit(3)'));
  assert.equal(r.ok, false);
  assert.equal(r.exitCode, 3);
  assert.match(r.stderr, /boom/);
  assert.equal(r.spawnError, null);
});

test('passes arguments literally, without a shell', async () => {
  const tricky = ['a b', 'quote"d', "single'q", '& echo injected', '|', ';', '%PATH%', '$HOME', 'ñandú ü'];
  const r = await runProcess(NODE, ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...tricky]);
  assert.equal(r.ok, true, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), tricky);
});

test('uses cwd and merges extraEnv over the environment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-runner-'));
  try {
    const r = await runProcess(NODE, js('process.stdout.write(process.cwd() + "|" + process.env.REEL_TEST_VAR + "|" + (process.env.PATH ? "path" : "nopath"))'), {
      cwd: dir, extraEnv: { REEL_TEST_VAR: 'value 42' },
    });
    assert.equal(r.ok, true, r.stderr);
    const [cwd, v, p] = r.stdout.split('|');
    assert.equal(fs.realpathSync(cwd!), fs.realpathSync(dir));
    assert.equal(v, 'value 42');
    assert.equal(p, 'path');
    assert.equal(r.cwd, path.resolve(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writes input to stdin', async () => {
  const r = await runProcess(NODE, js('let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(s.toUpperCase()))'), { input: 'línea uno\nlínea dos' });
  assert.equal(r.ok, true, r.stderr);
  assert.equal(r.stdout, 'LÍNEA UNO\nLÍNEA DOS');
});

test('closes stdin when no input is given (child sees EOF)', async () => {
  const r = await runProcess(NODE, js('process.stdin.on("data",()=>{}).on("end",()=>process.stdout.write("eof"))'), { timeoutMs: 10_000 });
  assert.equal(r.ok, true, r.stderr);
  assert.equal(r.stdout, 'eof');
});

test('times out and kills the process', async () => {
  const t0 = Date.now();
  const r = await runProcess(NODE, js('setInterval(()=>{}, 1000)'), { timeoutMs: 500, killGraceMs: 200 });
  assert.equal(r.timedOut, true);
  assert.equal(r.ok, false);
  assert.ok(Date.now() - t0 < 10_000, 'should not wait for the child to finish on its own');
});

test('timeout also kills grandchildren (process tree)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-tree-'));
  const pidFile = path.join(dir, 'grandchild.pid');
  try {
    const parent = `
      const { spawn } = require('node:child_process');
      const c = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));
      setInterval(()=>{}, 1000);`;
    const r = await runProcess(NODE, js(parent), { timeoutMs: 1500, killGraceMs: 200 });
    assert.equal(r.timedOut, true);
    const gpid = Number(fs.readFileSync(pidFile, 'utf8'));
    let alive = true;
    for (let i = 0; i < 30 && alive; i++) {
      try {
        process.kill(gpid, 0);
        await new Promise(res => setTimeout(res, 100));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, `grandchild ${gpid} still running`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('abort signal stops the process', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const r = await runProcess(NODE, js('setInterval(()=>{}, 1000)'), { signal: ac.signal, killGraceMs: 200 });
  assert.equal(r.aborted, true);
  assert.equal(r.ok, false);
});

test('an already-aborted signal never starts the process', async () => {
  const ac = new AbortController();
  ac.abort();
  const r = await runProcess(NODE, js('process.stdout.write("ran")'), { signal: ac.signal });
  assert.equal(r.ok, false);
  assert.equal(r.stdout, '');
  assert.equal(r.spawnError?.code, 'ABORT_ERR');
});

test('missing executable is reported, not thrown', async () => {
  const r = await runProcess('reel-no-such-tool-xyz', ['--version']);
  assert.equal(r.ok, false);
  assert.equal(r.executable, null);
  assert.equal(r.spawnError?.code, 'ENOENT');
  assert.equal(r.exitCode, null);
});

test('keeps only the tail of very large output and flags truncation', async () => {
  const r = await runProcess(NODE, js('process.stdout.write("x".repeat(200000) + "END")'), { maxOutputBytes: 1024 });
  assert.equal(r.ok, true, r.stderr);
  assert.equal(r.stdoutTruncated, true);
  assert.equal(r.stdout.length, 1024);
  assert.ok(r.stdout.endsWith('END'));
  assert.equal(r.stderrTruncated, false);
});

test('onLine streams complete lines from both streams', async () => {
  const seen: string[] = [];
  const r = await runProcess(NODE, js('console.log("a"); console.log("b"); console.error("c")'), {
    onLine: (stream, line) => seen.push(`${stream}:${line}`),
  });
  assert.equal(r.ok, true, r.stderr);
  assert.deepEqual(seen.filter(s => s.startsWith('stdout')), ['stdout:a', 'stdout:b']);
  assert.ok(seen.includes('stderr:c'));
});

test('runChecked returns the result on success and throws EngineError on failure', async () => {
  const ok = await runChecked(NODE, js('process.stdout.write("fine")'));
  assert.equal(ok.stdout, 'fine');
  await assert.rejects(runChecked(NODE, js('console.error("bad thing"); process.exit(2)')), (e: unknown) => {
    assert.ok(e instanceof EngineError);
    assert.equal(e.code, 'PROCESS_FAILED');
    assert.match(e.message, /exit 2/);
    assert.match(e.message, /bad thing/);
    return true;
  });
  await assert.rejects(runChecked('reel-no-such-tool-xyz'), (e: unknown) => e instanceof EngineError && e.code === 'PROCESS_SPAWN_FAILED');
  await assert.rejects(runChecked(NODE, js('setInterval(()=>{},1000)'), { timeoutMs: 300, killGraceMs: 100 }), (e: unknown) => e instanceof EngineError && e.code === 'PROCESS_TIMEOUT');
});

test('refuses .cmd/.bat on Windows', { skip: process.platform !== 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-cmd-'));
  const bat = path.join(dir, 'tool.cmd');
  fs.writeFileSync(bat, '@echo off\r\necho ran\r\n');
  try {
    const r = await runProcess(bat, ['& echo injected']);
    assert.equal(r.ok, false);
    assert.equal(r.spawnError?.code, 'EUNSAFE');
    assert.equal(r.stdout, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
