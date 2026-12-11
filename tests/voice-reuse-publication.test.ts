import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { publishVerifiedVoice } from '../src/voice/publish-reuse.js';

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-publish-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('publishes exclusively and verifies exact bytes', t => {
  const root = fixture(t), dest = path.join(root, 'voice'), data = Buffer.from('verified');
  publishVerifiedVoice(dest, new Map([['current/a.wav', data], ['voice.json', Buffer.from('{}')]]));
  assert.deepEqual(fs.readFileSync(path.join(dest, 'current/a.wav')), data);
  assert.equal(fs.readFileSync(path.join(dest, 'voice.json'), 'utf8'), '{}');
});

test('existing empty, populated, and symlink destinations remain unchanged', t => {
  const root = fixture(t);
  for (const kind of ['empty', 'populated', 'symlink']) {
    const target = path.join(root, kind), other = path.join(root, `${kind}-target`);
    if (kind === 'empty') fs.mkdirSync(target);
    if (kind === 'populated') { fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'keep'), 'original'); }
    if (kind === 'symlink') { fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'keep'), 'original'); fs.symlinkSync(other, target); }
    const before = kind === 'empty' ? [] : ['keep'];
    assert.throws(() => publishVerifiedVoice(target, new Map([['new', Buffer.from('x')]])));
    const actual = kind === 'symlink' ? other : target;
    assert.deepEqual(fs.readdirSync(actual).sort(), before);
    if (kind !== 'empty') assert.equal(fs.readFileSync(path.join(actual, 'keep'), 'utf8'), 'original');
  }
});

test('two independent processes race for one destination; exactly one wins', async t => {
  const root = fixture(t), dest = path.join(root, 'voice');
  const moduleUrl = new URL('../src/voice/publish-reuse.js', import.meta.url).href;
  const script = `const {publishVerifiedVoice}=await import(${JSON.stringify(moduleUrl)});try{publishVerifiedVoice(process.argv[1],new Map([['current/out',Buffer.from(process.argv[2])]]));process.exit(0)}catch(e){if(e.code==='EEXIST'||e.message==='voice destination already exists')process.exit(3);throw e}`;
  const run = (value: string) => new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dest, value], { stdio: 'ignore' });
    child.once('error', reject); child.once('exit', code => resolve(code ?? -1));
  });
  const results = await Promise.all([run('one'), run('two')]);
  assert.deepEqual(results.sort(), [0, 3]);
  assert.ok(['one', 'two'].includes(fs.readFileSync(path.join(dest, 'current/out'), 'utf8')));
});

test('rejects unsafe paths and cleans its owned reservation', t => {
  const root = fixture(t), dest = path.join(root, 'voice');
  assert.throws(() => publishVerifiedVoice(dest, new Map([['../escape', Buffer.from('x')]])));
  assert.equal(fs.existsSync(dest), false);
});
