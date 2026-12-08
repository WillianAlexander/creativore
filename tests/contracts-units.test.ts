// Unit tests for the contract building blocks: anchors, bindings, template version ranges, template registry.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalAnchor, compareAnchors, parseAnchor } from '../src/contracts/anchors.js';
import { lookup, parseBindPath, resolveParams } from '../src/contracts/bind.js';
import { checkContract, contractId, currentVersion } from '../src/contracts/registry.js';
import { parseTemplateRef, versionSatisfies } from '../src/contracts/semver-range.js';
import { loadTemplates } from '../src/contracts/templates.js';
import type { Asset } from '../src/contracts/types.js';
import { FIXTURE_TEMPLATES } from './helpers.js';

test('anchors parse, order and canonicalise', () => {
  assert.deepEqual(parseAnchor('@section.start'), { kind: 'section-start', line: null, offset: 0 });
  assert.deepEqual(parseAnchor('s03_02>'), { kind: 'line-end', line: 's03_02', offset: 0 });
  assert.deepEqual(parseAnchor('s03_02-0.25'), { kind: 'line-start', line: 's03_02', offset: -0.25 });
  assert.equal(parseAnchor('3s'), null);
  assert.equal(parseAnchor('@scene.start'), null);
  const idx = new Map([['a', 0], ['b', 1]]);
  const p = (s: string) => parseAnchor(s)!;
  assert.equal(compareAnchors(p('@section.start'), p('a'), idx), -1);
  assert.equal(compareAnchors(p('a>'), p('b'), idx), -1);
  assert.equal(compareAnchors(p('a'), p('a>'), idx), -1);
  assert.equal(compareAnchors(p('b+5'), p('@section.end-9'), idx), -1);
  assert.equal(compareAnchors(p('a+1'), p('a+0.5'), idx), 1);
  assert.equal(compareAnchors(p('a+0'), p('a'), idx), 0);
  assert.equal(canonicalAnchor(p('a+0')), 'a');
  assert.equal(canonicalAnchor(p('a>+1.50')), 'a>+1.5');
});

test('binding paths parse and look up content', () => {
  assert.deepEqual(parseBindPath('content.a.b[2].c'), ['a', 'b', 2, 'c']);
  assert.deepEqual(parseBindPath('content'), []);
  assert.equal(parseBindPath('project.title'), null);
  assert.equal(parseBindPath('content.a[-1]'), null);
  const content = { a: { b: [0, 1, { c: 'x' }] }, n: null };
  assert.deepEqual(lookup(content, ['a', 'b', 2, 'c']), { found: true, value: 'x' });
  assert.deepEqual(lookup(content, ['n']), { found: true, value: null });
  assert.equal(lookup(content, ['a', 'b', 3]).failedAt, 'content.a.b[3]');
  assert.equal(lookup(content, ['toString']).found, false, 'prototype keys are not content');
});

test('resolveParams replaces $bind and $asset deeply and reports problems with pointers', () => {
  const assets = new Map<string, Asset>([['logo', { id: 'logo', type: 'svg', path: 'a/logo.svg', sha256: '0'.repeat(64), license: { id: 'LicenseRef-Own' }, source: { kind: 'own' } }]]);
  const r = resolveParams(
    { t: { $bind: 'content.title' }, list: [{ $bind: 'content.items[1]' }, 'lit'], img: { $asset: 'logo' }, bad: { $bind: 'content.nope' }, keep: { $bind: 'x', other: 1 } },
    { title: 'Hola', items: ['a', 'b'] },
    assets,
  );
  assert.deepEqual(r.value, { t: 'Hola', list: ['b', 'lit'], img: { asset: 'logo', type: 'svg', path: 'a/logo.svg' }, bad: null, keep: { $bind: 'x', other: 1 } });
  assert.deepEqual(r.problems.map(p => [p.code, p.pointer]), [['BIND_UNRESOLVED', '/bad']]);
  assert.equal(r.bindings, 3);
  assert.deepEqual(r.assetRefs, ['logo']);
});

test('template version requirements', () => {
  assert.deepEqual(parseTemplateRef('explainer.title@^1.2.0'), { id: 'explainer.title', range: '^1.2.0' });
  assert.deepEqual(parseTemplateRef('explainer.title'), { id: 'explainer.title', range: null });
  const yes: Array<[string, string]> = [['1.2.0', '^1.2.0'], ['1.9.3', '^1'], ['1.2.5', '~1.2.0'], ['2.0.1', '2'], ['2.0.1', '2.0'], ['0.3.4', '^0.3.0'], ['1.2.0', '1.2.0']];
  const no: Array<[string, string]> = [['2.0.0', '^1.2.0'], ['1.1.9', '^1.2.0'], ['1.3.0', '~1.2.0'], ['0.4.0', '^0.3.0'], ['1.2.1', '1.2.0'], ['x', '^1'], ['1.0.0', '^a']];
  for (const [v, r] of yes) assert.equal(versionSatisfies(v, r), true, `${v} ${r}`);
  for (const [v, r] of no) assert.equal(versionSatisfies(v, r), false, `${v} ${r}`);
});

test('contract ids are versioned per kind', () => {
  assert.equal(currentVersion('project'), 1);
  assert.equal(contractId('scenes'), 'reel.scenes/v1');
  assert.equal(checkContract({ contract: 'reel.template/v1' }, 'template', 't.json').major, 1);
  assert.equal(checkContract([], 'template', 't.json').issues[0]!.code, 'NOT_AN_OBJECT');
});

test('template registry loads fixtures and reports broken manifests without throwing', async () => {
  const reg = await loadTemplates(FIXTURE_TEMPLATES);
  assert.deepEqual([...reg.templates.keys()].sort(), ['broken.manifest', 'explainer.bullets', 'explainer.globe', 'explainer.timeline', 'explainer.title']);
  assert.equal(reg.templates.get('explainer.title')!.valid, true);
  assert.equal(reg.templates.get('broken.manifest')!.valid, false);
  const title = reg.templates.get('explainer.title')!;
  assert.equal(title.params!({ title: 'x' }), true);
  assert.equal(title.params!({ title: '' }), false);
  const missing = await loadTemplates(FIXTURE_TEMPLATES + '-does-not-exist');
  assert.equal(missing.registryIssues[0]!.code, 'TEMPLATES_DIR_MISSING');
});
