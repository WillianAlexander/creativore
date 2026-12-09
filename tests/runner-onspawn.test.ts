// Process runner onSpawn option (phase 7.3, additive). Every child is `node -e <script>`, as in runner.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runProcess } from '../src/process/runner.js';

const NODE = process.execPath;

test('onSpawn receives the PID of the running child exactly once', async () => {
  const seen: number[] = [];
  let alive = false;
  const r = await runProcess(NODE, ['-e', 'console.log(process.pid); setTimeout(() => {}, 200)'], {
    onSpawn: pid => {
      seen.push(pid);
      try {
        process.kill(pid, 0);
        alive = true;
      } catch {
        alive = false;
      }
    },
  });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(String(seen[0]), r.stdout.trim(), 'the reported PID is the child that printed it');
  assert.equal(alive, true, 'the child exists when onSpawn runs');
});

test('onSpawn is not called when the process cannot start', async () => {
  let calls = 0;
  const missing = await runProcess('reel-no-such-tool-xyz', [], { onSpawn: () => { calls += 1; } });
  assert.equal(missing.spawnError?.code, 'ENOENT');
  const aborted = new AbortController();
  aborted.abort();
  const pre = await runProcess(NODE, ['-e', ''], { signal: aborted.signal, onSpawn: () => { calls += 1; } });
  assert.equal(pre.spawnError?.code, 'ABORT_ERR');
  assert.equal(calls, 0);
});

test('an onSpawn that throws does not change the run result', async () => {
  const r = await runProcess(NODE, ['-e', 'process.stdout.write("ok"); process.exit(4)'], { onSpawn: () => { throw new Error('boom'); } });
  assert.equal(r.exitCode, 4);
  assert.equal(r.stdout, 'ok');
  assert.equal(r.spawnError, null);
});

test('the PID given to onSpawn is the one a timeout kills (tree kill still works)', async () => {
  let pid = 0;
  const r = await runProcess(NODE, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 300, onSpawn: p => { pid = p; } });
  assert.equal(r.timedOut, true);
  assert.ok(pid > 0);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the child is gone after the timeout');
});
