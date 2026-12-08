import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseVersion, satisfies } from '../src/shared/version.js';

test('parses versions from real tool banners', () => {
  assert.deepEqual(parseVersion('v22.11.0'), [22, 11, 0]);
  assert.deepEqual(parseVersion('Python 3.12.3'), [3, 12, 3]);
  assert.deepEqual(parseVersion('7.0.2-static https://johnvansickle.com/ffmpeg/'), [7, 0, 2]);
  assert.deepEqual(parseVersion('7.1-full_build-www.gyan.dev'), [7, 1, 0]);
  assert.equal(parseVersion('no digits here'), null);
});

test('checks version ranges', () => {
  assert.equal(satisfies([22, 0, 0], '>=22'), true);
  assert.equal(satisfies([24, 22, 1], '>=22'), true);
  assert.equal(satisfies([20, 18, 0], '>=22'), false);
  assert.equal(satisfies([3, 12, 3], '>=3.11 <3.14'), true);
  assert.equal(satisfies([3, 14, 0], '>=3.11 <3.14'), false);
  assert.equal(satisfies([3, 10, 11], '>=3.11 <3.14'), false);
  assert.equal(satisfies([6, 1, 1], '>=7'), false);
  assert.throws(() => satisfies([1, 0, 0], '>=abc'));
});
