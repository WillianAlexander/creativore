// Lemo detection against synthetic library folders (never the real library).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { commitMatches, detectLemo, isLemoLibrary, readGitCommit } from '../src/lemo/detect.js';

const SHA = '439b98a0123456789abcdef0123456789abcdef0';

function fakeLib(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-lemo-'));
  for (const f of ['AGENTS.md', 'core/render/video.mjs', 'core/render/mux.sh', 'core/tts/tts.py']) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), '');
  }
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  return d;
}

function writeGit(repo: string, files: Record<string, string>): void {
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, '.git', f)), { recursive: true });
    fs.writeFileSync(path.join(repo, '.git', f), c);
  }
}

test('recognises the library by its marker files', () => {
  const d = fakeLib();
  try {
    assert.equal(isLemoLibrary(d), true);
    fs.rmSync(path.join(d, 'core/render/mux.sh'));
    assert.equal(isLemoLibrary(d), false);
    const info = detectLemo(d);
    assert.equal(info.found, false);
    assert.match(info.reason ?? '', /markers/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('missing folder is reported, not thrown', () => {
  const info = detectLemo(path.join(os.tmpdir(), 'reel-no-such-lemo-folder'));
  assert.equal(info.found, false);
  assert.equal(info.reason, 'folder does not exist');
});

test('reads the commit from a loose ref', () => {
  const d = fakeLib();
  try {
    writeGit(d, { HEAD: 'ref: refs/heads/main\n', 'refs/heads/main': SHA + '\n' });
    assert.deepEqual(readGitCommit(d), { sha: SHA, ref: 'refs/heads/main' });
    const info = detectLemo(d);
    assert.equal(info.found, true);
    assert.equal(info.version, '2.0.0');
    assert.equal(info.commit?.sha, SHA);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('reads the commit from packed-refs and from a detached HEAD', () => {
  const d = fakeLib();
  try {
    writeGit(d, { HEAD: 'ref: refs/heads/main\n', 'packed-refs': `# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/heads/main\n` });
    assert.equal(readGitCommit(d)?.sha, SHA);
    writeGit(d, { HEAD: SHA + '\n' });
    assert.deepEqual(readGitCommit(d), { sha: SHA, ref: null });
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('follows a .git file (worktree) to its git dir', () => {
  const d = fakeLib();
  const gd = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-gitdir-'));
  try {
    fs.writeFileSync(path.join(gd, 'HEAD'), SHA + '\n');
    fs.writeFileSync(path.join(d, '.git'), `gitdir: ${gd}\n`);
    assert.equal(readGitCommit(d)?.sha, SHA);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(gd, { recursive: true, force: true });
  }
});

test('no .git means no commit', () => {
  const d = fakeLib();
  try {
    assert.equal(readGitCommit(d), null);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('commit pin matching uses prefixes of at least 7 characters', () => {
  assert.equal(commitMatches(SHA, '439b98a'), true);
  assert.equal(commitMatches(SHA, '439B98A'), true);
  assert.equal(commitMatches(SHA, '439b98b'), false);
  assert.equal(commitMatches(SHA, '439b'), false);
});

test('classifies a venv from another OS as foreign', () => {
  const d = fakeLib();
  try {
    const foreign = process.platform === 'win32' ? ['.venv', 'bin', 'python'] : ['.venv', 'Scripts', 'python.exe'];
    fs.mkdirSync(path.join(d, ...foreign.slice(0, -1)), { recursive: true });
    fs.writeFileSync(path.join(d, ...foreign), '');
    assert.equal(detectLemo(d).venv.kind, 'foreign');
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

test('a venv with only pyvenv.cfg readable (unfollowable symlinks) is foreign, not missing', () => {
  const d = fakeLib();
  try {
    assert.equal(detectLemo(d).venv.kind, 'missing');
    fs.mkdirSync(path.join(d, '.venv'), { recursive: true });
    fs.writeFileSync(path.join(d, '.venv', 'pyvenv.cfg'), 'home = /usr/bin\n');
    const v = detectLemo(d).venv;
    assert.equal(v.kind, 'foreign');
    assert.equal(v.python, null);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
