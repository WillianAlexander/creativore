import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CONTRACTS, compileParamsSchema, validateDocument } from '../src/contracts/registry.js';
import { validateJob } from '../src/agent/jobs/validate.js';
import { loadAgentConfig } from '../src/agent/config.js';
import { TEMPLATE_REGISTRY, templateStatus } from '../src/agent/templates.js';
import { snapshot } from './helpers.js';

const root = path.resolve(import.meta.dirname, '..', '..');
const cfg = { contract: 'reel.agentconfig/v1' as const, home: null, blender: { path: null, requires: '>=4.5.0 <4.6.0' }, limits: { maxTimeoutSec: 7200, maxFrames: 2400, maxOutputMb: 20000, maxWidth: 3840, maxHeight: 2160, maxSamples: 4096 }, allowedEngines: ['cycles' as 'cycles'], verify: { backendTimeoutSec: 120, eeveeTimeoutSec: 120, listTimeoutSec: 60 }, executor: { threads: 0, stallSec: 900, pollMs: 1000, keepWorkOnSuccess: false, monitorRam: false } };
const fixtures = path.join(root, 'tests', 'fixtures', 'agent');
const fixture = (name: string): any => JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'));
const validJob = () => fixture('job.json');
test('agent contracts validate fixtures and preserve every existing registry entry', () => {
  const expected = ['project','scenes','template','theme','timeline','resolved','voice','audiotimeline','audioreport','production','preparelock','render','mux','finalqc','productionreport'];
  for (const [kind, file] of [['project','project.schema.json'],['scenes','scenes.schema.json'],['template','template.schema.json'],['theme','theme.schema.json'],['timeline','timeline.schema.json'],['resolved','resolved.schema.json'],['voice','voice.schema.json'],['audiotimeline','audio-timeline.schema.json'],['audioreport','audio-report.schema.json'],['production','production.schema.json'],['preparelock','prepare-lock.schema.json'],['render','render.schema.json'],['mux','mux.schema.json'],['finalqc','final-qc.schema.json'],['productionreport','production-report.schema.json']] as const) { const spec = CONTRACTS[kind]; assert.deepEqual(spec.supported, [1]); assert.equal(spec.schemaFile(1), `v1/${file}`); }
  for (const [kind, doc] of [['agentconfig',fixture('config.json')], ['agentjob',fixture('job.json')], ['agentcapabilities',fixture('capabilities.json')]] as const) {
    assert.equal(validateDocument(doc, kind, 'fixture.json').ok, true);
  }
  // later increments may add kinds after these; the 7.1 ones must stay first and in this order
  const v72 = ['agentjobrecord', 'agentjobstate', 'agentjobevent', 'agentqueue', 'agentlock', 'agentcoordinator'];
  const v73 = ['agentlease', 'agentprogress', 'agentattempt', 'agentartifacts'];
  const clips = ['clip', 'script'];
  assert.deepEqual(Object.keys(CONTRACTS), [...expected, 'agentconfig', 'agentjob', 'agentcapabilities', ...v72, ...v73, ...clips]);
  assert.deepEqual(compileParamsSchema({ type: 'object', properties: {}, additionalProperties: false }).error, null);
});

test('valid job passes schema and code rules', () => {
  assert.deepEqual(validateJob(validJob(), cfg, root, 'job.json'), { ok: true, issues: [] });
});
const schemaCases: Array<[string, (j: any) => void, string]> = [
  ['unknown root property', j => j.bad = true, ''], ['unknown scene property', j => j.scene.bad = true, '/scene'], ['unknown ext.blender property', j => j.ext.blender.bad = true, '/ext/blender'],
  ...['command','script','blendFile','executable','path','outDir'].map(key => [`forbidden ${key} field`, (j: any) => { j[key] = 'x'; }, ''] as [string,(j:any)=>void,string]),
];
for (const [name, mutate, pointer] of schemaCases) test(`job schema rejects ${name}`, () => {
  const j = validJob(); mutate(j); const r = validateJob(j, cfg, root, 'job.json');
  assert.equal(r.ok, false); assert.ok(r.issues.some(i => i.code === 'SCHEMA' && i.pointer === pointer), JSON.stringify(r.issues));
});

const codeCases: Array<[string, (j: any) => void, string, string]> = [
    ...['..','has/slash','has\\slash','Uppercase'].map(id => [`unsafe id ${id}`, (j: any) => { j.id = id; }, 'JOB_INVALID', '/id'] as [string,(j:any)=>void,string,string]), ['template', j => j.scene.template = 'ghost', 'JOB_TEMPLATE_UNKNOWN', '/scene/template'],
    ['version', j => j.scene.version = 2, 'JOB_TEMPLATE_VERSION', '/scene/version'], ['params', j => j.scene.params.extra = 1, 'JOB_PARAMS', '/scene/params'],
    ['format', j => j.output.format = 'mp4', 'SCHEMA', '/output/format'], ['engine', j => j.ext.blender.engine = 'eevee', 'JOB_ENGINE_NOT_ALLOWED', '/ext/blender/engine'],
    ['timeout', j => j.limits.timeoutSec = 7201, 'JOB_LIMIT_EXCEEDED', '/limits/timeoutSec'], ['frames order', j => j.profile.frames.end = 0, 'JOB_FRAMES', '/profile/frames/end'],
    ['frame limit', j => j.profile.frames.end = 3000, 'JOB_FRAMES', '/profile/frames/end'], ['odd width', j => j.profile.width = 1919, 'SCHEMA', '/profile/width'],
    ['width limit', j => j.profile.width = 4000, 'JOB_SIZE', '/profile/width'],
  ];
for (const [name, mutate, code, pointer] of codeCases) test(`job rule: ${name}`, () => {
  const j = validJob(); mutate(j); const r = validateJob(j, cfg, root, 'job.json'); assert.ok(r.issues.some(i => i.code === code && i.pointer === pointer), JSON.stringify(r.issues));
});

test('job validation is read-only; modified controlled template is rejected', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-job-'));
  try {
    const scene = path.join(root, TEMPLATE_REGISTRY['reference-orbit'].script);
    fs.mkdirSync(path.dirname(path.join(temp, TEMPLATE_REGISTRY['reference-orbit'].script)), { recursive: true });
    fs.copyFileSync(scene, path.join(temp, TEMPLATE_REGISTRY['reference-orbit'].script));
    const before = snapshot(temp); assert.equal(validateJob(validJob(), cfg, temp, 'job.json').ok, true); assert.deepEqual(snapshot(temp), before);
    fs.appendFileSync(path.join(temp, TEMPLATE_REGISTRY['reference-orbit'].script), '\n# changed\n');
    assert.ok(validateJob(validJob(), cfg, temp, 'job.json').issues.some(i => i.code === 'JOB_TEMPLATE_MODIFIED'));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('template availability reports the pinned prototype', () => {
  assert.equal(templateStatus('reference-orbit', 1, root).status, 'available');
});
