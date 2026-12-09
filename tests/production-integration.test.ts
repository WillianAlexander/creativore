// U9: end-to-end productions with real tools (Kokoro, Whisper, Chromium/Lemo video.mjs, Python mixer, FFmpeg) on
// copies of demo-neutral and neural-net-en, plus the selective-invalidation cases, failure/resume, interruption,
// single stage, integrity and the CLI. Build, cache, out and template folders are temporary; the repository's
// projects and templates are never written.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { checkChromium } from '../src/doctor/checks.js';
import { detectLemo } from '../src/lemo/detect.js';
import * as production from '../src/production/production.js';
import { probeMedia } from '../src/render/probe.js';
import { runProcess } from '../src/process/runner.js';
import { ROOT } from './helpers.js';

let cfg: EngineConfig;
let tmp: string;
let skip: string | false = false;
const timings: Record<string, number> = {};

before(async () => {
  cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  if (cfg.lemo.python === 'auto' || !fs.existsSync(cfg.lemo.python)) skip = `no Lemo Python venv for ${process.platform}`;
  const c = await checkChromium(cfg, detectLemo(cfg.lemo.path));
  if (!skip && c.status !== 'ok') skip = `Chromium not usable: ${c.detail}`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-prod-'));
  cfg.paths.build = path.join(tmp, 'build');
  cfg.paths.cache = path.join(tmp, 'build', '.cache');
  cfg.paths.out = path.join(tmp, 'out');
  cfg.paths.templates = path.join(tmp, 'templates');
  fs.cpSync(path.join(ROOT, 'templates'), cfg.paths.templates, { recursive: true });
  for (const id of ['demo-neutral', 'neural-net-en']) fs.cpSync(path.join(ROOT, 'projects', id), path.join(tmp, 'projects', id), { recursive: true });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const P = (id: string) => path.join(tmp, 'projects', id);
const sha = (f: string) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const rec = (id: string) => production.open(cfg, P(id)).orch.state().stages;
const statuses = (id: string) => Object.fromEntries(Object.entries(rec(id)).map(([k, v]) => [k, v.status]));
function edit(id: string, file: 'project.json' | 'scenes.json', f: (j: any) => void): void {
  const p = path.join(P(id), file);
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  f(j);
  fs.writeFileSync(p, JSON.stringify(j, null, 2));
}

async function produce(id: string, label: string): Promise<Awaited<ReturnType<typeof production.produce>>> {
  const t0 = Date.now();
  const r = await production.produce(cfg, P(id));
  timings[label] = Date.now() - t0;
  return r;
}

test('run refuses an unprepared project', { timeout: 60_000 }, async t => {
  if (skip) return t.skip(skip);
  await assert.rejects(production.run(cfg, P('demo-neutral')), (e: Error & { code?: string }) => e.code === 'PREPARE_STALE');
});

for (const id of ['demo-neutral', 'neural-net-en']) {
  test(`${id}: full production → verified MP4 (H.264 + copied AAC + mov_text) in out/`, { timeout: 1_800_000 }, async t => {
    if (skip) return t.skip(skip);
    const r = await produce(id, `${id}: first production`);
    assert.equal(r.prepare.ok, true, JSON.stringify(rec(id), null, 1).slice(0, 2000));
    assert.equal(r.run!.ok, true, JSON.stringify(Object.values(rec(id)).filter(s => s.status === 'failed').map(s => s.error)));
    assert.deepEqual(statuses(id), { validate: 'completed', voice: 'completed', stage: 'completed', render: 'completed', audio: 'completed', mux: 'completed', qc: 'completed', finalize: 'completed' });
    const report = production.buildReport(r.handle);
    assert.equal(report.complete, true);
    const mp4 = path.join(cfg.paths.out, id, `${id}.mp4`);
    const m = await probeMedia(cfg, mp4);
    const pj = JSON.parse(fs.readFileSync(path.join(P(id), 'project.json'), 'utf8'));
    assert.equal(m.video!.codec, 'h264');
    assert.equal(m.video!.pixFmt, 'yuv420p');
    assert.equal(m.video!.width, pj.output.width);
    assert.equal(m.video!.fps, pj.output.fps);
    assert.equal(m.audio!.codec, 'aac');
    assert.equal(m.audio!.sampleRate, 48000);
    assert.equal(m.audio!.channels, 2);
    assert.equal(m.subtitles[0]!.codec, 'mov_text');
    for (const f of [`subtitles_${pj.language.split('-')[0]}.srt`, 'poster.jpg', 'qc.json', 'production.json']) assert.ok(fs.existsSync(path.join(cfg.paths.out, id, f)), f);
    const qc = JSON.parse(fs.readFileSync(path.join(cfg.paths.out, id, 'qc.json'), 'utf8'));
    assert.equal(qc.ok, true);
    const { schemaValidator } = await import('../src/contracts/registry.js');
    const b = path.join(cfg.paths.build, id);
    for (const [kind, file] of [['production', 'production/state.json'], ['preparelock', 'production/prepare.lock.json'], ['render', 'render/render.json'], ['mux', 'package/mux.json'], ['finalqc', 'qc/qc.json'], ['productionreport', 'production/report.json']] as const) {
      const v = schemaValidator(kind, 1);
      assert.equal(v(JSON.parse(fs.readFileSync(path.join(b, file), 'utf8'))), true, `${file}: ${JSON.stringify(v.errors)}`);
    }
    const check = (k: string) => qc.checks.find((c: { id: string }) => c.id === k);
    assert.equal(check('aac-copied').status, 'ok', 'AAC packets identical to the phase-4 master');
    assert.equal(check('sync').status, 'ok');
    assert.ok(check('sync').value.length >= 4, 'one sync sample per scene');
    assert.equal(check('subtitle-content').status, 'ok');
    assert.equal(check('decode').status, 'ok');
  });
}

test('reproduction: a second production reuses every stage and runs nothing', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  if (!fs.existsSync(path.join(cfg.paths.out, 'demo-neutral', 'demo-neutral.mp4'))) return t.skip('first production did not complete');
  const before = sha(path.join(cfg.paths.out, 'demo-neutral', 'demo-neutral.mp4'));
  const r = await produce('demo-neutral', 'demo-neutral: second production (all cached)');
  assert.equal(r.run!.ok, true);
  assert.deepEqual(r.prepare.ran, []);
  assert.deepEqual(r.run!.ran, []);
  assert.equal(new Set(Object.values(statuses('demo-neutral'))).size, 1);
  assert.equal(statuses('demo-neutral').render, 'skipped');
  assert.equal(sha(path.join(cfg.paths.out, 'demo-neutral', 'demo-neutral.mp4')), before);
});

test('CASE 1 · music only: audio, mux, qc rebuilt; voice, stage and render reused (video not re-rendered)', { timeout: 1_200_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'demo-neutral';
  const s0 = rec(id);
  const video = path.join(cfg.paths.build, id, 'render', 'video.mp4');
  const videoSha = sha(video);
  const videoMtime = fs.statSync(video).mtimeMs;
  const mp4Before = sha(path.join(cfg.paths.out, id, `${id}.mp4`));
  edit(id, 'project.json', j => { j.music = { preset: 'soft-pulse', bpm: 96 }; });
  const r = await produce(id, 'case 1: music only');
  assert.equal(r.run!.ok, true, JSON.stringify(rec(id).audio?.error));
  const s1 = rec(id);
  for (const st of ['voice', 'stage', 'render']) assert.equal(s1[st]!.status, 'skipped', `${st} reused`);
  for (const st of ['audio', 'mux', 'qc', 'finalize']) assert.equal(s1[st]!.status, 'completed', `${st} rebuilt`);
  assert.equal(s1.render!.identity, s0.render!.identity, 'render identity unchanged');
  assert.equal(s1.render!.outputHash, s0.render!.outputHash);
  assert.equal(sha(video), videoSha, 'intermediate video bytes unchanged');
  assert.equal(fs.statSync(video).mtimeMs, videoMtime, 'intermediate video not rewritten');
  assert.notEqual(s1.audio!.outputHash, s0.audio!.outputHash, 'new audio');
  assert.notEqual(sha(path.join(cfg.paths.out, id, `${id}.mp4`)), mp4Before, 'new MP4');
  assert.match(s1.audio!.reason!, /inputs changed/);
  assert.equal(r.run!.ran.includes('render'), false);
});

test('CASE 2 · a visual text only: stage, render, mux, qc rebuilt; audio reused', { timeout: 1_200_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'demo-neutral';
  const s0 = rec(id);
  const master = path.join(cfg.paths.build, id, 'audio', 'master.wav');
  const masterSha = sha(master);
  edit(id, 'scenes.json', j => { j.scenes[1].params.heading = 'Tres momentos que definieron la IA'; });
  const r = await produce(id, 'case 2: visual text only');
  assert.equal(r.run!.ok, true, JSON.stringify(Object.values(rec(id)).filter(s => s.error).map(s => s.error)));
  const s1 = rec(id);
  assert.equal(s1.voice!.status, 'skipped');
  for (const st of ['stage', 'render', 'mux', 'qc', 'finalize']) assert.equal(s1[st]!.status, 'completed', `${st} rebuilt`);
  assert.equal(s1.audio!.status, 'skipped', 'audio reused');
  assert.equal(s1.audio!.identity, s0.audio!.identity);
  assert.equal(sha(master), masterSha);
  assert.notEqual(s1.render!.outputHash, s0.render!.outputHash);
});

test('CASE 3 · a moved cue: stage, render, audio, mux, qc rebuilt', { timeout: 1_200_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'demo-neutral';
  const s0 = rec(id);
  edit(id, 'scenes.json', j => { j.scenes[1].cues[0].at = 'm2+0.8'; });
  const r = await produce(id, 'case 3: moved cue');
  assert.equal(r.run!.ok, true);
  const s1 = rec(id);
  assert.equal(s1.voice!.status, 'skipped');
  for (const st of ['stage', 'render', 'audio', 'mux', 'qc', 'finalize']) assert.equal(s1[st]!.status, 'completed', `${st} rebuilt`);
  assert.notEqual(s1.audio!.identity, s0.audio!.identity, 'the effect moved with the cue');
});

test('failure and resume: a broken template fails render, audio still completes; after the fix only the failed branch reruns', { timeout: 1_800_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'neural-net-en';
  const tpl = path.join(cfg.paths.templates, 'explainer.stat', 'template.js');
  const good = fs.readFileSync(tpl, 'utf8');
  try {
    fs.writeFileSync(tpl, good.replace('function create(ctx) {', "function create(ctx) {\n  throw new Error('deliberately broken for the resume test');"));
    edit(id, 'project.json', j => { j.music = { preset: 'soft-pulse' }; }); // also give audio real work
    const r = await produce(id, 'failure run');
    assert.equal(r.run!.ok, false);
    const s = rec(id);
    assert.equal(s.render!.status, 'failed');
    assert.match(s.render!.error!.message, /video\.mjs failed|deliberately broken/);
    assert.equal(s.audio!.status, 'completed', 'independent branch completed');
    for (const st of ['mux', 'qc', 'finalize']) assert.equal(s[st]!.status, 'pending');
    assert.equal(production.buildReport(r.handle).complete, false, 'not marked complete');
  } finally {
    fs.writeFileSync(tpl, good);
  }
  const r2 = await produce(id, 'resume after fix');
  assert.equal(r2.run!.ok, true);
  const s2 = rec(id);
  assert.equal(s2.audio!.status, 'skipped', 'audio from the failed run reused');
  assert.equal(s2.render!.status, 'completed');
  assert.equal(production.buildReport(r2.handle).complete, true);
});

test('prepare/run separation: changing narration after prepare makes run stop with PREPARE_STALE', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'neural-net-en';
  const orig = fs.readFileSync(path.join(P(id), 'project.json'), 'utf8');
  try {
    await production.prepare(cfg, P(id));
    edit(id, 'project.json', j => { j.narration[0].text = 'A neural network learns from its mistakes.'; });
    // run must not synthesise voice itself: the prepared stages are frozen
    await assert.rejects(production.run(cfg, P(id)), (e: Error & { code?: string }) => e.code === 'PREPARE_STALE' && /voice|validate/.test(e.message));
  } finally {
    fs.writeFileSync(path.join(P(id), 'project.json'), orig);
  }
});

test('interruption and integrity: a stage left running, or a tampered MP4, is rebuilt on the next run', { timeout: 900_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'neural-net-en';
  await production.prepare(cfg, P(id));
  const stateFile = path.join(cfg.paths.build, id, 'production', 'state.json');
  const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  st.stages.qc.status = 'running';
  fs.writeFileSync(stateFile, JSON.stringify(st));
  const r = await production.run(cfg, P(id));
  assert.equal(r.result.ok, true);
  assert.deepEqual(r.result.ran, ['qc', 'finalize'].filter(x => r.result.ran.includes(x)).length ? r.result.ran : ['qc']);
  assert.match(rec(id).qc!.reason!, /interrupted/);
  const pkg = path.join(cfg.paths.build, id, 'package', `${id}.mp4`);
  const buf = fs.readFileSync(pkg);
  fs.writeFileSync(pkg, buf.subarray(0, buf.length - 1000));
  const r2 = await production.run(cfg, P(id));
  assert.equal(r2.result.ok, true);
  assert.ok(r2.result.ran.includes('mux'));
  assert.match(rec(id).mux!.reason!, /output changed/);
});

test('single stage: run --stage with ready dependencies; refused for prepare stages', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const id = 'neural-net-en';
  const r = await production.run(cfg, P(id), { only: 'mux', force: ['mux'] });
  assert.deepEqual(r.result.ran, ['mux']);
  await assert.rejects(production.run(cfg, P(id), { only: 'voice' }), /belongs to prepare/);
});

test('CLI: produce, status, report and qc work through the public interface', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const conf = path.join(tmp, 'engine.config.json');
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine.config.json'), 'utf8'));
  base.lemo.path = cfg.lemo.path;
  base.paths = { ...base.paths, build: cfg.paths.build, out: cfg.paths.out, cache: cfg.paths.cache, templates: cfg.paths.templates, themes: path.join(ROOT, 'themes'), projects: path.join(tmp, 'projects') };
  base.tools = { ...base.tools, ffmpeg: cfg.tools.ffmpeg, ffprobe: cfg.tools.ffprobe, python: cfg.tools.python };
  base.lemo.python = cfg.lemo.python;
  fs.writeFileSync(conf, JSON.stringify(base));
  const cli = path.join(ROOT, 'dist', 'src', 'cli', 'reel.js');
  const node = (args: string[]) => runProcess(process.execPath, [cli, ...args, '--config', conf], { timeoutMs: 900_000 });
  const p = await node(['produce', 'neural-net-en', '--json']);
  assert.equal(p.exitCode, 0, p.stderr.slice(-2000) + p.stdout.slice(-2000));
  assert.equal(JSON.parse(p.stdout).report.complete, true);
  const s = await node(['status', 'neural-net-en', '--json']);
  assert.equal(s.exitCode, 0);
  const sj = JSON.parse(s.stdout);
  assert.equal(sj.complete, true);
  assert.ok(sj.stages.every((x: { upToDate: boolean }) => x.upToDate));
  const rep = await node(['report', 'neural-net-en']);
  assert.equal(rep.exitCode, 0);
  assert.match(rep.stdout, /complete: yes/);
  const q = await node(['qc', 'neural-net-en']);
  assert.equal(q.exitCode, 0, q.stdout);
  assert.match(q.stdout, /QC PASSED/);
  const bad = await node(['run', 'neural-net-en', '--stage', 'nope']);
  assert.equal(bad.exitCode, 2);
});

test('timings (informational)', t => {
  if (skip) return t.skip(skip);
  t.diagnostic(JSON.stringify(Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, `${(v / 1000).toFixed(1)} s`]))));
  fs.writeFileSync(path.join(os.tmpdir(), `reel-production-timings-${process.platform}.json`), JSON.stringify(timings, null, 1));
});
