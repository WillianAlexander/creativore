import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { validatePng } from '../src/agent/exec/png.js';
import { writePng } from './helpers/agent-png.js';

const profile = { width: 2, height: 2 };

test('PNG validation accepts valid image and rejects malformed content without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-png-'));
  try {
    const valid = path.join(dir, 'valid.png');
    const data = writePng(valid, 2, 2);
    const result = validatePng(valid, profile);
    assert.equal(result.ok, true);
    if (result.ok) { assert.equal(result.bytes, data.length); assert.equal(result.sha256.length, 64); }
    const cases: Array<[string, Buffer]> = [
      ['signature.png', Buffer.from('not png')],
      ['truncated.png', data.subarray(0, data.length - 12)],
      ['empty.png', Buffer.alloc(0)],
      ['overflow.png', Buffer.concat([data.subarray(0, 8), Buffer.from([255, 255, 255, 255]), data.subarray(12)])],
      ['iendlater.png', Buffer.concat([data, Buffer.from([0])])],
    ];
    for (const [name, bytes] of cases) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, bytes);
      assert.equal(validatePng(file, profile).ok, false, name);
    }
    const wrong = path.join(dir, 'wrong.png');
    writePng(wrong, 1, 2);
    assert.equal(validatePng(wrong, profile).ok, false);
    assert.equal(validatePng(path.join(dir, 'missing.png'), profile).ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
