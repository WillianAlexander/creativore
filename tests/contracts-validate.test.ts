// Project validation through the public API (validateProject): positive fixtures and one negative case per rule.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { before, test } from 'node:test';
import { loadTemplates, type TemplateRegistry } from '../src/contracts/templates.js';
import { validateProject, type ValidationReport } from '../src/contracts/validate.js';
import { FIXTURES, FIXTURE_TEMPLATES, snapshot, tempProject, type TempProject } from './helpers.js';

let registry: TemplateRegistry;
before(async () => {
  registry = await loadTemplates(FIXTURE_TEMPLATES);
});

const validate = (dir: string): Promise<ValidationReport> => validateProject(dir, { templatesDir: FIXTURE_TEMPLATES, registry });

/** Mutates a copy of a fixture, validates it, and returns the report. */
async function mutated(fixture: string, change: (t: TempProject) => void): Promise<ValidationReport> {
  const t = tempProject(fixture);
  try {
    change(t);
    return await validate(t.dir);
  } finally {
    t.cleanup();
  }
}

function codes(r: ValidationReport, severity: 'error' | 'warning' = 'error'): string[] {
  return r.issues.filter(i => i.severity === severity).map(i => i.code);
}

/** Asserts the report fails with exactly this error code (once) at this file/pointer, and nothing else. */
function expectOnly(r: ValidationReport, code: string, file: string, pointer: string): void {
  assert.equal(r.ok, false, `expected ${code}, got a valid report`);
  assert.deepEqual(codes(r), [code], JSON.stringify(r.issues, null, 1));
  const i = r.issues.find(x => x.code === code)!;
  assert.equal(i.file, file);
  assert.equal(i.pointer, pointer);
  assert.ok(i.message.length > 0);
}

// ---------- positive ----------

test('fixture "minimal" is valid', async () => {
  const r = await validate(path.join(FIXTURES, 'projects', 'minimal'));
  assert.equal(r.ok, true, JSON.stringify(r.issues, null, 1));
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.project, { id: 'minimal', contract: 'reel.project/v1' });
  assert.deepEqual(r.templatesUsed, [{ id: 'explainer.title', version: '1.2.0', kind: 'canvas2d' }]);
});

test('fixture "explainer-demo" is valid (bindings, assets, silent section, cues, version ranges)', async () => {
  const r = await validate(path.join(FIXTURES, 'projects', 'explainer-demo'));
  assert.equal(r.ok, true, JSON.stringify(r.issues, null, 1));
  assert.deepEqual(r.issues, []);
  assert.equal(r.scenes.count, 4);
  assert.deepEqual(r.templatesUsed.map(t => t.id).sort(), ['explainer.bullets', 'explainer.timeline', 'explainer.title']);
});

test('validation never writes: project files are byte-identical before and after, valid or not', async () => {
  const t = tempProject('explainer-demo');
  try {
    t.scenes.scenes[0].params.title = { $bind: 'content.nope' };
    t.save();
    const before = snapshot(t.dir);
    const r = await validate(t.dir);
    assert.equal(r.ok, false);
    assert.deepEqual(snapshot(t.dir), before);
  } finally {
    t.cleanup();
  }
});

// ---------- files and contracts ----------

test('missing scenes.json → FILE_MISSING', async () => {
  const r = await mutated('minimal', t => fs.rmSync(path.join(t.dir, 'scenes.json')));
  expectOnly(r, 'FILE_MISSING', 'scenes.json', '');
});

test('broken JSON → JSON_PARSE', async () => {
  const r = await mutated('minimal', t => fs.writeFileSync(path.join(t.dir, 'project.json'), '{ "contract": '));
  assert.equal(codes(r)[0], 'JSON_PARSE');
  assert.equal(r.issues[0]!.file, 'project.json');
});

test('a UTF-8 BOM is accepted', async () => {
  const r = await mutated('minimal', t => {
    const f = path.join(t.dir, 'project.json');
    fs.writeFileSync(f, '\uFEFF' + fs.readFileSync(f, 'utf8'));
  });
  assert.equal(r.ok, true, JSON.stringify(r.issues));
});

test('contract versioning: missing, malformed, wrong kind, newer and older majors', async () => {
  const cases: Array<[unknown, string, RegExp]> = [
    [undefined, 'CONTRACT_MISSING', /expected "reel.project\/v1"/],
    ['project/v1', 'CONTRACT_INVALID', /not a contract id/],
    ['reel.scenes/v1', 'CONTRACT_KIND_MISMATCH', /must be a project/],
    ['reel.project/v2', 'CONTRACT_UNSUPPORTED', /newer than this engine supports .*upgrade reel-engine/],
    ['reel.project/v0', 'CONTRACT_UNSUPPORTED', /no migration from v0/],
  ];
  for (const [value, code, msg] of cases) {
    const r = await mutated('minimal', t => {
      if (value === undefined) delete t.project.contract;
      else t.project.contract = value;
      t.save();
    });
    expectOnly(r, code, 'project.json', '/contract');
    assert.match(r.issues[0]!.message, msg);
  }
});

test('scenes.json has its own contract check', async () => {
  const r = await mutated('minimal', t => { t.scenes.contract = 'reel.scenes/v9'; t.save(); });
  expectOnly(r, 'CONTRACT_UNSUPPORTED', 'scenes.json', '/contract');
});

// ---------- schema (shape) ----------

test('schema errors carry a JSON pointer and a readable message', async () => {
  const cases: Array<[(t: TempProject) => void, string, string, RegExp]> = [
    [t => { t.project.colour = 'red'; }, 'project.json', '', /unknown property "colour"/],
    [t => { t.project.output.fps = 23.976; }, 'project.json', '/output/fps', /one of \[24,25,30,50,60\]/],
    [t => { t.project.output.width = 1921; }, 'project.json', '/output/width', /multiple of 2/],
    [t => { delete t.project.voice.voice; }, 'project.json', '/voice', /missing required property "voice"/],
    [t => { t.project.voice.provider = 'openai'; }, 'project.json', '/voice/provider', /one of/],
    [t => { t.project.id = 'Bad Id'; }, 'project.json', '/id', /pattern/],
    [t => { t.scenes.scenes[0].from = '1.5s'; }, 'scenes.json', '/scenes/0/from', /pattern/],
    [t => { t.scenes.scenes[0].template = 'title'; }, 'scenes.json', '/scenes/0/template', /pattern/],
    [t => { t.scenes.scenes[0].camera = { zoom: [1] }; }, 'scenes.json', '/scenes/0/camera/zoom', /fewer than 2|NOT have fewer/],
  ];
  for (const [change, file, pointer, msg] of cases) {
    const r = await mutated('minimal', t => { change(t); t.save(); });
    assert.equal(r.ok, false, `${file}${pointer} should fail`);
    const hit = r.issues.find(i => i.code === 'SCHEMA' && i.file === file && i.pointer === pointer);
    assert.ok(hit, `no SCHEMA issue at ${file}#${pointer}: ${JSON.stringify(r.issues)}`);
    assert.match(hit.message, msg);
  }
});

test('asset paths must stay relative and inside the project (schema)', async () => {
  for (const bad of ['../outside.svg', '/etc/passwd', 'C:/Windows/win.ini', 'assets\\logo.svg', 'assets/../../x']) {
    const r = await mutated('explainer-demo', t => { t.project.assets[0].path = bad; t.save(); });
    assert.ok(r.issues.some(i => i.code === 'SCHEMA' && i.pointer === '/assets/0/path'), `${bad} should be rejected`);
  }
});

test('provenance rules: download needs url + retrievedAt, generated needs tool, derived needs from', async () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ kind: 'download', url: 'https://example.org/x' }, 'retrievedAt'],
    [{ kind: 'generated' }, 'tool'],
    [{ kind: 'derived' }, 'from'],
  ];
  for (const [source, missing] of cases) {
    const r = await mutated('explainer-demo', t => { t.project.assets[0].source = source; t.save(); });
    const hit = r.issues.find(i => i.pointer === '/assets/0/source' && i.message.includes(`"${missing}"`));
    assert.ok(hit, `expected missing "${missing}": ${JSON.stringify(r.issues)}`);
  }
});

// ---------- project cross-references ----------

test('duplicate section id → SECTION_DUPLICATE', async () => {
  const r = await mutated('explainer-demo', t => { t.project.sections.push({ id: 'intro', duration: 2 }); t.save(); });
  assert.ok(codes(r).includes('SECTION_DUPLICATE'));
  assert.equal(r.issues.find(i => i.code === 'SECTION_DUPLICATE')!.pointer, '/sections/3/id');
});

test('duplicate narration id → LINE_DUPLICATE', async () => {
  const r = await mutated('explainer-demo', t => { t.project.narration[1].id = 'i1'; t.save(); });
  assert.ok(codes(r).includes('LINE_DUPLICATE'));
});

test('narration in an undeclared section → SECTION_UNKNOWN', async () => {
  const r = await mutated('minimal', t => { t.project.narration[0].section = 'ghost'; t.save(); });
  assert.ok(codes(r).includes('SECTION_UNKNOWN'));
  assert.equal(r.issues.find(i => i.code === 'SECTION_UNKNOWN')!.pointer, '/narration/0/section');
});

test('narration out of section order → NARRATION_ORDER', async () => {
  const r = await mutated('explainer-demo', t => {
    const n = t.project.narration;
    [n[1], n[2]] = [n[2], n[1]];
    t.save();
  });
  assert.ok(codes(r).includes('NARRATION_ORDER'));
});

test('section without narration and without duration → SECTION_EMPTY', async () => {
  const r = await mutated('explainer-demo', t => { delete t.project.sections[2].duration; t.save(); });
  expectOnly(r, 'SECTION_EMPTY', 'project.json', '/sections/2');
});

test('duration on a narrated section → warning SECTION_DURATION_IGNORED', async () => {
  const r = await mutated('explainer-demo', t => { t.project.sections[0].duration = 5; t.save(); });
  assert.equal(r.ok, true);
  assert.deepEqual(codes(r, 'warning'), ['SECTION_DURATION_IGNORED']);
});

test('voice provider "file" needs an audio asset per line', async () => {
  const r = await mutated('minimal', t => { t.project.voice = { provider: 'file' }; t.save(); });
  expectOnly(r, 'LINE_FILE_MISSING', 'project.json', '/narration/0');
  const r2 = await mutated('explainer-demo', t => {
    t.project.voice = { provider: 'file' };
    for (const l of t.project.narration) l.file = 'logo';
    t.save();
  });
  assert.ok(codes(r2).every(c => c === 'ASSET_TYPE'));
  assert.equal(codes(r2).length, 5);
});

// ---------- assets: hash, presence, licence, provenance ----------

test('modified asset file → ASSET_HASH_MISMATCH', async () => {
  const r = await mutated('explainer-demo', t => fs.appendFileSync(path.join(t.dir, 'assets', 'logo.svg'), '<!-- edited -->'));
  assert.deepEqual(codes(r), ['ASSET_HASH_MISMATCH', 'ASSET_UNUSABLE']);
  const hash = r.issues.find(i => i.code === 'ASSET_HASH_MISMATCH')!;
  assert.equal(hash.pointer, '/assets/0/sha256');
  assert.match(hash.message, /declared 0ce1|declared [0-9a-f]{64}/);
});

test('missing asset file → ASSET_MISSING', async () => {
  const r = await mutated('explainer-demo', t => fs.rmSync(path.join(t.dir, 'assets', 'milestones.csv')));
  expectOnly(r, 'ASSET_MISSING', 'project.json', '/assets/1/path');
});

test('duplicate asset id → ASSET_DUPLICATE', async () => {
  const r = await mutated('explainer-demo', t => { t.project.assets[1].id = 'logo'; t.save(); });
  assert.ok(codes(r).includes('ASSET_DUPLICATE'));
});

test('licences with extra terms need acceptedTerms; attribution licences need attribution', async () => {
  const sa = await mutated('explainer-demo', t => { t.project.assets[1].license.id = 'CC-BY-SA-4.0'; t.save(); });
  expectOnly(sa, 'LICENSE_TERMS_NOT_ACCEPTED', 'project.json', '/assets/1/license');
  const ok = await mutated('explainer-demo', t => { Object.assign(t.project.assets[1].license, { id: 'CC-BY-NC-4.0', acceptedTerms: true }); t.save(); });
  assert.equal(ok.ok, true, JSON.stringify(ok.issues));
  const noAttr = await mutated('explainer-demo', t => { delete t.project.assets[1].license.attribution; t.save(); });
  expectOnly(noAttr, 'LICENSE_ATTRIBUTION_MISSING', 'project.json', '/assets/1/license');
  const unknown = await mutated('explainer-demo', t => { t.project.assets[0].license.id = 'WTFPL'; t.save(); });
  assert.equal(unknown.ok, true);
  assert.deepEqual(codes(unknown, 'warning'), ['LICENSE_UNKNOWN']);
});

test('derived asset must name declared sources → ASSET_PROVENANCE_UNKNOWN', async () => {
  const r = await mutated('explainer-demo', t => { t.project.assets[0].source = { kind: 'derived', from: ['ghost'] }; t.save(); });
  expectOnly(r, 'ASSET_PROVENANCE_UNKNOWN', 'project.json', '/assets/0/source/from/0');
});

// ---------- scenes ↔ project ----------

test('scenes for another project → PROJECT_MISMATCH', async () => {
  const r = await mutated('minimal', t => { t.scenes.project = 'other'; t.save(); });
  expectOnly(r, 'PROJECT_MISMATCH', 'scenes.json', '/project');
});

test('duplicate scene id → SCENE_DUPLICATE', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[1].id = 'opening'; t.save(); });
  expectOnly(r, 'SCENE_DUPLICATE', 'scenes.json', '/scenes/1/id');
});

test('scene in an undeclared section → SECTION_UNKNOWN', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[3].section = 'ghost'; t.save(); });
  assert.ok(codes(r).includes('SECTION_UNKNOWN'));
  assert.equal(r.issues.find(i => i.code === 'SECTION_UNKNOWN')!.pointer, '/scenes/3/section');
});

// ---------- scenes ↔ templates ----------

test('unknown template → TEMPLATE_UNKNOWN', async () => {
  const r = await mutated('minimal', t => { t.scenes.scenes[0].template = 'explainer.nope'; t.save(); });
  expectOnly(r, 'TEMPLATE_UNKNOWN', 'scenes.json', '/scenes/0/template');
});

test('version requirement not met → TEMPLATE_VERSION', async () => {
  for (const ref of ['explainer.title@^2.0.0', 'explainer.title@~1.1', 'explainer.title@1.3']) {
    const r = await mutated('minimal', t => { t.scenes.scenes[0].template = ref; t.save(); });
    expectOnly(r, 'TEMPLATE_VERSION', 'scenes.json', '/scenes/0/template');
  }
  for (const ref of ['explainer.title@^1.0.0', 'explainer.title@~1.2', 'explainer.title@1', 'explainer.title@1.2.0']) {
    const r = await mutated('minimal', t => { t.scenes.scenes[0].template = ref; t.save(); });
    assert.equal(r.ok, true, `${ref}: ${JSON.stringify(r.issues)}`);
  }
});

test('template not compatible with the theme → TEMPLATE_THEME', async () => {
  const r = await mutated('explainer-demo', t => { t.project.theme = 'crt-amber'; t.save(); });
  expectOnly(r, 'TEMPLATE_THEME', 'scenes.json', '/scenes/1/template');
});

test('invalid template manifest → TEMPLATE_INVALID plus the manifest errors', async () => {
  const r = await mutated('minimal', t => { t.scenes.scenes[0].template = 'broken.manifest'; t.save(); });
  assert.equal(r.ok, false);
  assert.ok(codes(r).includes('TEMPLATE_INVALID'));
  const manifestIssues = r.issues.filter(i => i.file.endsWith(path.join('broken.manifest', 'template.json')));
  assert.ok(manifestIssues.length >= 4, JSON.stringify(manifestIssues));
  for (const p of ['/version', '/kind', '/themes', '/params/type']) assert.ok(manifestIssues.some(i => i.pointer === p), `missing ${p}`);
});

test('an invalid template that no scene uses does not fail the project', async () => {
  const r = await validate(path.join(FIXTURES, 'projects', 'minimal'));
  assert.equal(r.ok, true);
  assert.ok(registry.issuesById.get('broken.manifest')!.length > 0);
});

test('GPU template on CPU-first config → warning TEMPLATE_NOT_CPU', async () => {
  const r = await mutated('minimal', t => { t.scenes.scenes[0].template = 'explainer.globe'; t.scenes.scenes[0].params = { label: 'x' }; t.save(); });
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.deepEqual(codes(r, 'warning'), ['TEMPLATE_NOT_CPU']);
});

// ---------- anchors and tiling ----------

test('anchor on a line that does not exist → ANCHOR_UNKNOWN_LINE', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[0].to = 'zz9'; t.scenes.scenes[1].from = 'zz9'; t.save(); });
  assert.deepEqual([...new Set(codes(r))], ['ANCHOR_UNKNOWN_LINE']);
  assert.equal(r.issues[0]!.pointer, '/scenes/0/to');
});

test('anchor on a line of another section → ANCHOR_OTHER_SECTION', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[0].to = 'h1'; t.scenes.scenes[1].from = 'h1'; t.save(); });
  assert.deepEqual([...new Set(codes(r))], ['ANCHOR_OTHER_SECTION']);
});

test('line anchor in a silent section → ANCHOR_SILENT_SECTION', async () => {
  const r = await mutated('explainer-demo', t => {
    t.project.narration.push({ id: 'o1', section: 'intro', text: 'x' });
    t.scenes.scenes[3].to = 'o1';
    t.save();
  });
  assert.ok(codes(r).includes('ANCHOR_OTHER_SECTION') || codes(r).includes('ANCHOR_SILENT_SECTION'));
});

test('scene that ends before it starts → ANCHOR_ORDER', async () => {
  const r = await mutated('explainer-demo', t => {
    t.scenes.scenes[2].from = 'h2';
    t.scenes.scenes[2].to = 'h1>';
    t.save();
  });
  assert.ok(codes(r).includes('ANCHOR_ORDER'));
  const same = await mutated('explainer-demo', t => { t.scenes.scenes[2].from = 'h2+1'; t.scenes.scenes[2].to = 'h2+0.5'; t.save(); });
  assert.ok(codes(same).includes('ANCHOR_ORDER'));
});

test('scenes must tile their section → SCENE_GAP', async () => {
  const gap = await mutated('explainer-demo', t => { t.scenes.scenes[1].from = 'i2+0.5'; t.scenes.scenes[1].cues = []; t.save(); });
  expectOnly(gap, 'SCENE_GAP', 'scenes.json', '/scenes/1/from');
  const late = await mutated('explainer-demo', t => { t.scenes.scenes[2].from = 'h1'; t.scenes.scenes[2].cues = []; t.save(); });
  expectOnly(late, 'SCENE_GAP', 'scenes.json', '/scenes/2/from');
  const early = await mutated('explainer-demo', t => { t.scenes.scenes[3].to = '@section.end-1'; t.save(); });
  expectOnly(early, 'SCENE_GAP', 'scenes.json', '/scenes/3/to');
  const equivalent = await mutated('explainer-demo', t => { t.scenes.scenes[0].to = 'i2+0'; t.save(); });
  assert.equal(equivalent.ok, true, JSON.stringify(equivalent.issues));
});

test('section without scenes → SECTION_NO_SCENE', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes.pop(); t.save(); });
  expectOnly(r, 'SECTION_NO_SCENE', 'scenes.json', '/scenes');
});

test('scenes of one section split by another section → SECTION_SCENES_SPLIT', async () => {
  const r = await mutated('explainer-demo', t => {
    const s = t.scenes.scenes;
    [s[1], s[2]] = [s[2], s[1]];
    t.save();
  });
  assert.ok(codes(r).includes('SECTION_SCENES_SPLIT'));
});

test('sections out of order → SECTION_ORDER', async () => {
  const r = await mutated('explainer-demo', t => {
    const s = t.scenes.scenes;
    t.scenes.scenes = [s[2], s[0], s[1], s[3]];
    t.save();
  });
  assert.ok(codes(r).includes('SECTION_ORDER'));
});

// ---------- cues, sfx, bindings, params ----------

test('cue outside its scene → CUE_OUTSIDE_SCENE', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[0].cues[0].at = 'i2+1'; t.save(); });
  expectOnly(r, 'CUE_OUTSIDE_SCENE', 'scenes.json', '/scenes/0/cues/0/at');
});

test('cue action the template does not know → CUE_UNKNOWN_ACTION', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[2].cues[0].action = 'explode'; t.save(); });
  expectOnly(r, 'CUE_UNKNOWN_ACTION', 'scenes.json', '/scenes/2/cues/0/action');
});

test('sfx event the template never emits → warning SFX_UNKNOWN', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[0].sfx = ['whoosh', 'thunder']; t.save(); });
  assert.equal(r.ok, true);
  assert.deepEqual(codes(r, 'warning'), ['SFX_UNKNOWN']);
});

test('binding to missing content → BIND_UNRESOLVED with the failing path', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[2].params.highlight = { $bind: 'content.milestones[9].year' }; t.save(); });
  expectOnly(r, 'BIND_UNRESOLVED', 'scenes.json', '/scenes/2/params/highlight');
  assert.match(r.issues[0]!.message, /content\.milestones\[9\]/);
});

test('asset reference to an undeclared asset → ASSET_UNKNOWN', async () => {
  const r = await mutated('explainer-demo', t => { t.scenes.scenes[0].params.logo = { $asset: 'ghost' }; t.save(); });
  expectOnly(r, 'ASSET_UNKNOWN', 'scenes.json', '/scenes/0/params/logo');
});

test('scene referencing a declared but broken asset → ASSET_UNUSABLE (not "undeclared")', async () => {
  const r = await mutated('explainer-demo', t => fs.rmSync(path.join(t.dir, 'assets', 'logo.svg')));
  assert.deepEqual(codes(r), ['ASSET_MISSING', 'ASSET_UNUSABLE']);
  assert.equal(r.issues.find(i => i.code === 'ASSET_UNUSABLE')!.pointer, '/scenes/0/params/logo');
});

test('resolved params are checked against the template params schema → PARAMS_INVALID', async () => {
  const tooMany = await mutated('explainer-demo', t => { t.project.content.points = ['a', 'b', 'c', 'd', 'e', 'f', 'g']; t.save(); });
  expectOnly(tooMany, 'PARAMS_INVALID', 'scenes.json', '/scenes/1/params/items');
  const wrongType = await mutated('explainer-demo', t => { t.project.content.milestones[0].year = 'mil novecientos'; t.save(); });
  expectOnly(wrongType, 'PARAMS_INVALID', 'scenes.json', '/scenes/2/params/events/0/year');
  const extra = await mutated('minimal', t => { t.scenes.scenes[0].params.colour = 'red'; t.save(); });
  expectOnly(extra, 'PARAMS_INVALID', 'scenes.json', '/scenes/0/params');
  const missing = await mutated('minimal', t => { t.scenes.scenes[0].params = {}; t.save(); });
  expectOnly(missing, 'PARAMS_INVALID', 'scenes.json', '/scenes/0/params');
});
