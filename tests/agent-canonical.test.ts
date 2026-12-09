import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vectors from './fixtures/agent/jcs/rfc8785-vectors.json' with { type: 'json' };
import { canonicalSha256, canonicalize, parseIJson } from '../src/agent/store/canonical.js';

function bits(hex: string): number {
  const bytes = Buffer.from(hex, 'hex');
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getFloat64(0, false);
}

test('official RFC 8785 serialization and sorting vectors', () => {
  const primitive = vectors.vectors[0]!;
  assert.equal(canonicalize(parseIJson(primitive.input)), primitive.expected);
  const sorting = vectors.vectors[1]!;
  const parsed = parseIJson(sorting.input) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), sorting.keyOrder);
  assert.equal(canonicalize(parsed), sorting.expected.replace('\\u0080', '\u0080'));
});

test('every RFC 8785 Appendix B number uses ECMAScript serialization', () => {
  for (const row of vectors.appendixB) {
    const hex = row[0]!;
    const expected = row[1]!;
    const value = bits(hex);
    if (expected === null) assert.throws(() => canonicalize(value));
    else assert.equal(canonicalize(value), expected, hex);
  }
});

test('I-JSON parser rejects duplicates, lone surrogates, unsafe integers and trailing data', () => {
  for (const input of ['{"a":1,"a":2}', '{"nested":{"a":1,"a":2}}', '{"a":1,"\\u0061":2}', '"\\ud800"', '9007199254740992', 'true false', '1e999']) {
    assert.throws(() => parseIJson(input), { code: 'MANIFEST_INVALID' });
  }
});

test('canonicalization normalizes whitespace, line endings, BOM, escapes, keys and number forms', () => {
  const inputs = ['{"b":1,"a":"\\u20ac"}', '{\r\n "a":"€", "b":1 }', '\uFEFF { "b" : 1 , "a" : "€" }'];
  assert.equal(new Set(inputs.map(input => canonicalSha256(parseIJson(input)))).size, 1);
  assert.equal(canonicalize({ '😀': 1, '€': 2, '\uE000': 3, a: 4 }), '{"a":4,"€":2,"😀":1,"":3}');
  assert.equal(canonicalize(parseIJson('[1E30,4.50,-0,0.000001,1e-7,2e-3]')), '[1e+30,4.5,0,0.000001,1e-7,0.002]');
  assert.equal(canonicalize({ nested: [{ z: true, a: null }] }), '{"nested":[{"a":null,"z":true}]}');
});

test('fixed canonical SHA-256 values are stable, including the on-disk job fixture', () => {
  const jobFile = path.join(import.meta.dirname, '../../tests/fixtures/agent/job.json');
  const job = parseIJson(fs.readFileSync(jobFile, 'utf8'));
  assert.equal(canonicalSha256({ a: 1, b: 2 }), '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777');
  assert.equal(canonicalSha256({ nested: [{ x: true }, null], name: '€' }), '9741f3ef614fa2f8a3389575abb1c49f152779555a9e3d03c57d84856f934eea');
  assert.equal(canonicalSha256(job), 'd466c022a2bad36c69ecc1a07705f51c23ad741a11387c2bd082185cd4012594');
});
