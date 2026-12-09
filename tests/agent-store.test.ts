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
