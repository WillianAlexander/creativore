import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { appendLine, writeFileAtomic } from '../src/agent/store/atomic.js';
import { assertInside, assertNoLinks, jobDirFor } from '../src/agent/store/fsguard.js';
import { classifyHolder, currentIdentity } from '../src/agent/store/identity.js';

const temp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'agent-store-'));

test('instance identity is memoized and includes process start where available', () => {
  const identity = currentIdentity();
  assert.equal(currentIdentity(), identity);
  assert.equal(identity.pid, process.pid);
  assert.ok(identity.instanceId);
  assert.ok(identity.hostname);
  assert.ok(identity.at);
  assert.equal(typeof identity.processStart === 'string' || identity.processStart === null, true);
});

test('holder classification requires positive death evidence', () => {
  const self = currentIdentity();
  assert.equal(classifyHolder(self), 'live');
  assert.equal(classifyHolder({ ...self, hostname: 'another-host' }), 'unknown');
  assert.equal(classifyHolder({ ...self, pid: undefined }), 'unknown');
  assert.equal(classifyHolder({ ...self, at: undefined }), 'unknown');
  if (process.platform === 'linux' && self.processStart) assert.equal(classifyHolder({ ...self, processStart: 'fake-start' }), 'dead');
});

test('atomic writes replace complete content without temporary files', () => {
  const home = temp();
  try {
    const file = path.join(home, 'value.json');
    writeFileAtomic(file, 'first');
    writeFileAtomic(file, 'second');
    assert.equal(fs.readFileSync(file, 'utf8'), 'second');
    assert.deepEqual(fs.readdirSync(home), ['value.json']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('appendLine rejects embedded newlines and writes one complete line', () => {
  const home = temp();
  try {
    const file = path.join(home, 'events');
    assert.throws(() => appendLine(file, 'bad\nline'));
    appendLine(file, '{"seq":1}');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"seq":1}\n');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('filesystem guards reject traversal, outside paths and symlink or junction components', () => {
  const home = temp();
  const root = path.join(home, 'home');
  fs.mkdirSync(root);
  try {
    assert.throws(() => assertInside(root, path.join(root, '..', 'outside')), { code: 'PATH_UNSAFE' });
    assert.throws(() => jobDirFor(home, '../escape'), { code: 'PATH_UNSAFE' });
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => assertNoLinks(root, path.join(root, 'link', 'child')), { code: 'PATH_UNSAFE' });
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('directory renames retry transient Windows errors but never retry onto an existing target', async () => {
  const { renameDirWithRetry } = await import('../src/agent/store/atomic.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-rename-'));
  try {
    const from = path.join(dir, 'from');
    const to = path.join(dir, 'to');
    fs.mkdirSync(from);
    let calls = 0;
    const flaky = (a: string, b: string): void => {
      calls += 1;
      if (calls <= 2) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      fs.renameSync(a, b);
    };
    renameDirWithRetry(from, to, flaky, 'win32');
    assert.equal(calls, 3);
    assert.equal(fs.existsSync(to), true);
    assert.equal(fs.existsSync(from), false);
    fs.mkdirSync(from);
    let conflictCalls = 0;
    const conflict = (): void => {
      conflictCalls += 1;
      throw Object.assign(new Error('exists'), { code: 'EPERM' });
    };
    assert.throws(() => renameDirWithRetry(from, to, conflict, 'win32'), { code: 'EPERM' });
    assert.equal(conflictCalls, 1, 'an existing target is not retried');
    let linuxCalls = 0;
    assert.throws(() => renameDirWithRetry(from, path.join(dir, 'other'), () => { linuxCalls += 1; throw Object.assign(new Error('x'), { code: 'EPERM' }); }, 'linux'), { code: 'EPERM' });
    assert.equal(linuxCalls, 1, 'no retry outside Windows');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
