// Phase 4 acceptance with real tools: Kokoro narration, Python mixer, FFmpeg mastering and QC, on demo-neutral,
// neural-net-en and a real human recording (provider "file"). Temporary build/cache folders; projects are only read.
// Skipped when this OS has no Lemo Python venv configured.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { extractEvents } from '../src/audio/events.js';
import { runAudio, type AudioReport } from '../src/audio/pipeline.js';
import { runQc, type Analysis } from '../src/audio/qc.js';
import { runAudioJob } from '../src/audio/worker.js';
import { measureLoudness } from '../src/audio/master.js';
import { buildAudioTimeline } from '../src/audio/timeline.js';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { schemaValidator } from '../src/contracts/registry.js';
import { checkChromium } from '../src/doctor/checks.js';
import { detectLemo } from '../src/lemo/detect.js';
import { runProcess } from '../src/process/runner.js';
import { LemoRenderer } from '../src/render/lemo.js';
import type { ThemeData } from '../src/runtime/core.js';
import { stageProject } from '../src/stage/stage-project.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { runVoice } from '../src/voice/pipeline.js';
import { ROOT } from './helpers.js';

let cfg: EngineConfig;
let tmp: string;
let skip: string | false = false;
const reports = new Map<string, AudioReport>();

before(() => {
  cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  if (cfg.lemo.python === 'auto' || !fs.existsSync(cfg.lemo.python)) skip = `no Lemo Python venv for ${process.platform}`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-audio-it-'));
  cfg.paths.build = path.join(tmp, 'build');
  cfg.paths.cache = path.join(tmp, 'build', '.cache');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function stemPeakDb(file: string, at: number, len = 0.35): Promise<number> {
  const r = await runProcess(cfg.tools.ffmpeg, ['-hide_banner', '-nostats', '-ss', String(Math.max(0, at - 0.02)), '-t', String(len), '-i', file, '-af', 'astats=metadata=0:reset=0', '-f', 'null', '-'], { timeoutMs: 60_000 });
  const m = /Overall[\s\S]*?Peak level dB:\s*(-?[\d.]+|-inf)/.exec(r.stderr);
  return m && m[1] !== '-inf' ? Number(m[1]) : -200;
}

const sha = (f: string): string => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

for (const id of ['demo-neutral', 'neural-net-en']) {
  test(`${id}: narration + music + synced effects, ducked, mastered to -14 LUFS / -1 dBTP, QC clean`, { timeout: 900_000 }, async t => {
    if (skip) return t.skip(skip);
    const v = await runVoice(cfg, path.join(ROOT, 'projects', id));
    assert.equal(v.ok, true, JSON.stringify(v.issues));
    const r = await runAudio(cfg, path.join(ROOT, 'projects', id));
    assert.equal(r.ok, true, JSON.stringify(r.issues.filter(i => i.severity === 'error'), null, 1));
    const rep = r.report!;
    reports.set(id, rep);
    assert.equal(schemaValidator('audioreport', 1)(rep), true);
    assert.equal(rep.cached, false);
    // real narration: every voice line is an input and the narration stem carries speech
    assert.equal(rep.inputs.filter(i => i.kind === 'narration').length, v.manifest!.lines.length);
    for (const l of v.manifest!.lines) assert.equal(rep.inputs.find(i => i.id === `nar:${l.id}`)!.sha256, l.sha256, 'the mix uses the exact voice files');
    const levels = rep.stems.levels as Record<string, { rmsDb: number | null }>;
    assert.ok(levels.narration!.rmsDb! > -40, 'narration audible');
    // background music
    assert.ok(rep.inputs.some(i => i.kind === 'music'));
    assert.ok(levels.music!.rmsDb! > -60 && levels.music!.rmsDb! < levels.narration!.rmsDb!, 'music under the voice');
    // effects at scene events: each sfx track starts at its event time and the stem has energy right there
    const atl = r.timeline!;
    const fx = atl.tracks.filter(x => x.bus === 'sfx');
    assert.ok(fx.length >= 3);
    for (const tr of fx) assert.equal(tr.at, Math.max(0, tr.event!.t));
    const stem = path.join(r.audioDir!, 'stems', 'sfx.wav');
    for (const tr of fx.slice(0, 4)) assert.ok((await stemPeakDb(stem, tr.at)) > -50, `effect audible at ${tr.at} s`);
    assert.ok((await stemPeakDb(stem, 0.0, 0.05)) < -50 || fx[0]!.at < 0.1, 'silence before the first effect');
    // ducking during narration
    const duck = rep.ducking as { measuredDb: number; targetDb: number };
    assert.ok(duck.measuredDb <= duck.targetDb * 0.75, `music ducked ${duck.measuredDb} dB (target ${duck.targetDb})`);
    // loudness and peaks, master and AAC
    const f = (rep.mastering as { final: { master: { integrated: number; truePeak: number }; aac: { integrated: number; truePeak: number } } }).final;
    assert.ok(Math.abs(f.master.integrated + 14) <= 0.5, `master ${f.master.integrated} LUFS`);
    assert.ok(f.master.truePeak <= -0.95 && f.aac.truePeak <= -0.95, `true peaks ${f.master.truePeak} / ${f.aac.truePeak}`);
    // delivery formats
    const probe = await runProcess(cfg.tools.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'csv=p=0', path.join(r.audioDir!, `${id}.m4a`)]);
    assert.equal(probe.stdout.trim(), 'aac,48000,2');
    const wav = await runProcess(cfg.tools.ffprobe, ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'csv=p=0', path.join(r.audioDir!, 'master.wav')]);
    assert.equal(wav.stdout.trim(), 'pcm_s24le,48000,2');
    assert.deepEqual(rep.qc.filter(c => c.status === 'fail'), []);
  });
}

test('cache and rebuild: unchanged inputs are served from the cache; a forced rebuild gives identical bytes', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const first = reports.get('neural-net-en');
  if (!first) return t.skip('neural-net-en audio did not run');
  const cached = await runAudio(cfg, path.join(ROOT, 'projects', 'neural-net-en'));
  assert.equal(cached.report!.cached, true);
  assert.equal(cached.report!.cacheKey, first.cacheKey);
  const rebuilt = await runAudio(cfg, path.join(ROOT, 'projects', 'neural-net-en'), { force: true });
  assert.equal(rebuilt.report!.cached, false);
  for (const k of Object.keys(first.outputs)) assert.equal(rebuilt.report!.outputs[k]!.sha256, first.outputs[k]!.sha256, `${k} reproducible`);
  // a parameter change misses the cache
  const copy = path.join(tmp, 'projects', 'neural-quiet');
  fs.cpSync(path.join(ROOT, 'projects', 'neural-net-en'), copy, { recursive: true });
  const pj = JSON.parse(fs.readFileSync(path.join(copy, 'project.json'), 'utf8'));
  pj.output.loudness = -18;
  pj.output.truePeak = -2;
  fs.writeFileSync(path.join(copy, 'project.json'), JSON.stringify(pj));
  const quiet = await runAudio(cfg, copy);
  assert.equal(quiet.ok, true, JSON.stringify(quiet.issues));
  assert.notEqual(quiet.report!.cacheKey, first.cacheKey);
  const f = (quiet.report!.mastering as { final: { master: { integrated: number; truePeak: number } } }).final;
  assert.ok(Math.abs(f.master.integrated + 18) <= 0.5, `configurable loudness: ${f.master.integrated}`);
  assert.ok(f.master.truePeak <= -1.95, `configurable ceiling: ${f.master.truePeak}`);
});

test('scene events computed in Node equal the renderer\'s window.EV (no rendering needed for audio)', { timeout: 300_000 }, async t => {
  if (skip) return t.skip(skip);
  const lemo = detectLemo(cfg.lemo.path);
  const c = await checkChromium(cfg, lemo);
  if (c.status !== 'ok') return t.skip(`Chromium not usable: ${c.detail}`);
  for (const id of ['demo-neutral', 'neural-net-en']) {
    if (!reports.has(id)) return t.skip(`${id} audio did not run`);
    const st = await stageProject(cfg, id, { timing: 'voice', out: path.join(tmp, 'stage-ev', id) });
    assert.equal(st.resolve.ok, true);
    const templates = await TemplateRegistry.discover([cfg.paths.templates]);
    const node = await extractEvents(st.resolve.resolved!, templates, st.resolve.theme!.manifest as unknown as ThemeData);
    const browser = await new LemoRenderer({ lib: cfg.lemo.path }).exportEvents(st.stageDir!, { width: 1920, height: 1080 });
    assert.deepEqual(node, browser.ev);
  }
});

test('human recording (provider "file"): Apollo 11 radio voice is converted, checked, mixed and mastered', { timeout: 900_000 }, async t => {
  if (skip) return t.skip(skip);
  const dir = path.join(tmp, 'projects', 'apollo');
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  const src = path.join(ROOT, 'tests', 'fixtures', 'recordings', 'apollo11-small-step.mp3');
  fs.copyFileSync(src, path.join(dir, 'audio', 'small-step.mp3'));
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    contract: 'reel.project/v1', id: 'apollo', title: 'One small step', language: 'en-US', output: { width: 1920, height: 1080, fps: 24 }, theme: 'neutral',
    voice: { provider: 'file', asr: { policy: 'warn' } }, music: { preset: 'ambient-pad', bpm: 70, key: 'D minor' },
    timing: { sectionLead: 1.0, endHold: 2.0 },
    sections: [{ id: 'quote' }],
    narration: [{ id: 'q1', section: 'quote', text: "That's one small step for man, one giant leap for mankind.", file: 'small-step' }],
    assets: [{ id: 'small-step', type: 'audio', path: 'audio/small-step.mp3', sha256: sha(src), license: { id: 'LicenseRef-PublicDomain' },
      source: { kind: 'download', url: 'https://www.nasa.gov/wp-content/uploads/2015/01/590331main_ringtone_smallStep.mp3', retrievedAt: '2026-12-08T00:00:00Z', author: 'NASA' } }],
  }));
  fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify({ contract: 'reel.scenes/v1', project: 'apollo', scenes: [{ id: 'q', section: 'quote', template: 'explainer.title', params: { title: 'One small step', subtitle: 'Apollo 11, 1969' } }] }));
  const v = await runVoice(cfg, dir);
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  const line = v.manifest!.lines[0]!;
  assert.equal(line.provider, 'file');
  assert.equal(line.model, 'recording');
  assert.ok(line.duration > 5 && line.duration <= 13, `recording kept, edges trimmed: ${line.duration} s`);
  assert.ok(['ok', 'mismatch'].includes(line.asr!.status), 'speech check ran on the human voice');
  assert.ok(line.asr!.score! > 0.5, `Whisper recognised the quote (${line.asr!.heard}, ${line.asr!.score})`);
  const r = await runAudio(cfg, dir);
  assert.equal(r.ok, true, JSON.stringify(r.issues.filter(i => i.severity === 'error')));
  const f = (r.report!.mastering as { final: { master: { integrated: number; truePeak: number } } }).final;
  assert.ok(Math.abs(f.master.integrated + 14) <= 0.5 && f.master.truePeak <= -0.95);
  assert.equal(r.report!.inputs.find(i => i.id === 'nar:q1')!.sha256, line.sha256);
});

test('error detection on real audio: dropouts, clipping and a silent music bed are reported', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const d = path.join(tmp, 'errors');
  fs.mkdirSync(d, { recursive: true });
  const ff = (args: string[]) => runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', ...args], { timeoutMs: 60_000 });
  // 20 s of tone with a 4 s digital dropout at 8–12 s; and a hard-clipped square wave
  assert.ok((await ff(['-f', 'lavfi', '-i', 'sine=f=440:d=20', '-af', "volume='if(between(t,8,12),0,0.3)':eval=frame", '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', path.join(d, 'dropout.wav')])).ok);
  assert.ok((await ff(['-f', 'lavfi', '-i', 'aevalsrc=exprs=if(lt(mod(t\\,0.01)\\,0.005)\\,1.2\\,-1.2)|if(lt(mod(t\\,0.01)\\,0.005)\\,1.2\\,-1.2):s=48000:d=20', '-c:a', 'pcm_s24le', path.join(d, 'clipped.wav')])).ok);
  const an = await runAudioJob<{ results: Analysis[] }>(cfg, { op: 'analyze', files: [path.join(d, 'dropout.wav'), path.join(d, 'clipped.wav')], silenceDb: -60, minSilence: 1.5 });
  const [drop, clip] = an.results as [Analysis, Analysis];
  // 50 ms analysis windows: the reported span is within one window of the real 8–12 s dropout
  assert.equal(drop.silences.length, 1);
  assert.ok(Math.abs(drop.silences[0]![0] - 8) <= 0.051 && Math.abs(drop.silences[0]![1] - 12) <= 0.051, JSON.stringify(drop.silences));
  // generated at 48 kHz in stereo (no resampling or down-mix gain): ±1.2 → every sample sits at full scale,
  // one continuous clipped run per channel
  assert.ok(clip.clippedRuns >= 2, `clipped runs ${clip.clippedRuns}`);
  assert.equal((clip as Analysis & { fullScaleSamples: number }).fullScaleSamples, 20 * 48000 * 2);
  const loud = await measureLoudness(cfg, path.join(d, 'clipped.wav'));
  const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'projects', 'demo-neutral', 'project.json'), 'utf8'));
  const tl = { contract: 'reel.timeline/v1' as const, project: p.id, source: 'voice' as const, dur: 20, sections: [], subtitles: [],
    lines: [{ id: 'a', section: 'x', t0: 1, t1: 18, text: 'x', audio: { file: 'a.wav', sha256: 'a'.repeat(64), duration: 17 } }] };
  const { timeline } = buildAudioTimeline(p, tl, [], {}, cfg.audio);
  const base = { timeline, sourceDurations: { 'nar:a': 17, music: 20 }, aacLoudness: loud, aacDuration: 20, inputs: [], ducking: { enabled: false, targetDb: -9, measuredDb: null }, events: { mapped: 0, placed: 0 } };
  const qDrop = runQc({ ...base, master: drop, masterLoudness: loud, premix: drop });
  assert.equal(qDrop.find(c => c.id === 'silence')!.status, 'fail');
  assert.match(qDrop.find(c => c.id === 'silence')!.detail, /8(\.\d+)?–12(\.\d+)? s/);
  const qClip = runQc({ ...base, master: clip, masterLoudness: loud, premix: clip });
  assert.equal(qClip.find(c => c.id === 'clipping')!.status, 'fail');
  assert.equal(qClip.find(c => c.id === 'true-peak')!.status, 'fail');

  // end to end: a project whose music asset is pure digital silence → the music bed is "sounding" but silent
  if (!reports.has('neural-net-en')) return t.skip('neural-net-en voice did not run');
  const copy = path.join(tmp, 'projects', 'neural-silent-music');
  fs.cpSync(path.join(ROOT, 'projects', 'neural-net-en'), copy, { recursive: true });
  assert.ok((await ff(['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '40', '-c:a', 'pcm_s24le', path.join(copy, 'silence.wav')])).ok);
  const pj = JSON.parse(fs.readFileSync(path.join(copy, 'project.json'), 'utf8'));
  pj.music = { preset: 'asset', asset: 'bed' };
  pj.assets = [{ id: 'bed', type: 'audio', path: 'silence.wav', sha256: sha(path.join(copy, 'silence.wav')), license: { id: 'LicenseRef-Own' }, source: { kind: 'generated', tool: 'ffmpeg anullsrc' } }];
  fs.writeFileSync(path.join(copy, 'project.json'), JSON.stringify(pj));
  const bad = await runAudio(cfg, copy);
  assert.equal(bad.ok, false, 'a silent music bed must not pass');
  assert.ok(bad.issues.some(i => i.code === 'QC_SILENCE' && i.severity === 'error'), JSON.stringify(bad.issues.map(i => i.code)));
});
