// Acceptance tests for phase 3 with the real Kokoro voice and the real speech check (faster-whisper), on the two
// reference projects. Build and cache folders are temporary; the projects are only read.
// Skipped (with the reason) when this OS has no Lemo Python venv configured (engine.local.json / REEL_LEMO_PYTHON).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { schemaValidator } from '../src/contracts/registry.js';
import type { Project } from '../src/contracts/types.js';
import { stageProject } from '../src/stage/stage-project.js';
import { runVoice, voiceDirFor, type VoiceResult } from '../src/voice/pipeline.js';
import { EdgeProvider, KokoroProvider, VoiceError } from '../src/voice/providers.js';
import { runProcess } from '../src/process/runner.js';
import { createHash } from 'node:crypto';
import { readWavInfo } from '../src/voice/wav.js';
import { ROOT } from './helpers.js';

let cfg: EngineConfig;
let tmp: string;
let skip: string | false = false;
const results = new Map<string, VoiceResult>();

before(() => {
  cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  if (cfg.lemo.python === 'auto' || !fs.existsSync(cfg.lemo.python)) skip = `no Lemo Python venv for ${process.platform} (set lemo.python in engine.local.json)`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-voice-it-'));
  cfg.paths.build = path.join(tmp, 'build');
  cfg.paths.cache = path.join(tmp, 'build', '.cache');
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const project = (id: string): Project => JSON.parse(fs.readFileSync(path.join(ROOT, 'projects', id, 'project.json'), 'utf8'));

function parseSrt(file: string): Array<{ t0: number; t1: number; text: string }> {
  const sec = (s: string): number => {
    const [h, m, rest] = s.split(':');
    const [ss, ms] = rest!.split(',');
    return Number(h) * 3600 + Number(m) * 60 + Number(ss) + Number(ms) / 1000;
  };
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n\r?\n/).map(block => {
    const lines = block.split(/\r?\n/);
    const [a, b] = lines[1]!.split(' --> ');
    return { t0: sec(a!), t1: sec(b!), text: lines.slice(2).join(' ') };
  });
}

for (const id of ['demo-neutral', 'neural-net-en']) {
  test(`${id}: real voice, real durations, word-timed subtitles`, { timeout: 900_000 }, async t => {
    if (skip) return t.skip(skip);
    const p = project(id);
    const r = await runVoice(cfg, path.join(ROOT, 'projects', id));
    results.set(id, r);
    assert.equal(r.ok, true, JSON.stringify(r.issues, null, 1));
    // both projects generate voice, with the provider the project asks for
    assert.equal(r.manifest!.lines.length, p.narration.length);
    assert.ok(r.manifest!.lines.every(l => l.provider === 'kokoro' && l.voice === p.voice.voice));
    // traceability: model identity (content hashes), language and exact parameters
    for (const l of r.manifest!.lines) {
      assert.match(l.model!, /^kokoro-v1\.0@onnx:[0-9a-f]{16}\+voices:[0-9a-f]{16}$/);
      assert.equal(l.language, id === 'demo-neutral' ? 'es' : 'en-us');
      assert.deepEqual(l.params, { voice: p.voice.voice, speed: 0.92, lang: l.language });
      assert.equal(l.alignment, 'asr');
    }
    assert.ok(!r.issues.some(i => i.code === 'ALIGNMENT_APPROXIMATE'));
    assert.equal(schemaValidator('voice', 1)(r.manifest), true);
    // durations come from the audio files
    for (const l of r.timeline!.lines) {
      const wav = path.join(voiceDirFor(cfg, id), l.audio!.file);
      const real = readWavInfo(wav).duration;
      assert.ok(Math.abs(l.t1 - l.t0 - real) < 0.002, `${l.id}: timeline ${l.t1 - l.t0} vs audio ${real}`);
      assert.ok(real > 0.8, `${l.id} has real speech`);
    }
    // the speech check heard what the script says
    for (const l of r.manifest!.lines) assert.equal(l.asr!.status, 'ok', `${l.id}: heard "${l.asr!.heard}" (${l.asr!.score})`);
    assert.ok(r.timeline!.lines.every(l => l.words!.some(w => w.source === 'asr')), 'word times come from the recogniser');
    // subtitles are exactly the narration text, in order, within each line's speech
    const srt = parseSrt(r.srt!);
    assert.equal(srt.map(c => c.text).join(' '), p.narration.map(l => l.text).join(' '));
    for (const c of srt) {
      const line = r.timeline!.lines.find(l => c.t0 >= l.t0 - 0.002 && c.t0 <= l.t1);
      assert.ok(line, `cue at ${c.t0} starts inside a spoken line`);
    }
    for (let i = 1; i < srt.length; i++) assert.ok(srt[i]!.t0 >= srt[i - 1]!.t1, 'cues never overlap');
  });
}

test('scenes are placed on the real narration times', { timeout: 300_000 }, async t => {
  if (skip) return t.skip(skip);
  for (const id of ['demo-neutral', 'neural-net-en']) {
    if (!results.get(id)?.ok) return t.skip(`${id} voice did not run`);
    const st = await stageProject(cfg, id, { timing: 'voice', out: path.join(tmp, 'stage', id) });
    assert.equal(st.resolve.ok, true, JSON.stringify(st.resolve.issues));
    const doc = st.resolve.resolved!;
    const tl = results.get(id)!.timeline!;
    assert.equal(doc.timelineSource, 'voice');
    assert.equal(doc.dur, tl.dur);
    const line = (lid: string) => tl.lines.find(l => l.id === lid)!;
    const scene = (sid: string) => doc.scenes.find(s => s.id === sid)!;
    if (id === 'demo-neutral') {
      assert.equal(scene('momentos').t0, tl.sections.find(s => s.id === 'momentos')!.t0);
      assert.deepEqual(scene('momentos').cues.map(c => c.t), ['m2', 'm3'].map(x => Math.round((line(x).t0 - scene('momentos').t0) * 1000) / 1000));
      assert.equal(scene('portada').cues[0]!.t, Math.round((line('i2').t0 - scene('portada').t0) * 1000) / 1000);
    } else {
      assert.equal(scene('scale-b').t0, line('c2').t0, 'second stat starts exactly when its line is spoken');
      assert.equal(scene('scale-a').t1, line('c2').t0);
    }
    assert.deepEqual(doc.subtitles, tl.subtitles, 'burned-in subtitles = SRT cues');
  }
});

test('reproducible: a second run is served from the cache with identical timeline and SRT', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const first = results.get('neural-net-en');
  if (!first?.ok) return t.skip('neural-net-en voice did not run');
  const srt1 = fs.readFileSync(first.srt!, 'utf8');
  const tl1 = JSON.stringify(first.timeline);
  const again = await runVoice(cfg, path.join(ROOT, 'projects', 'neural-net-en'));
  assert.equal(again.ok, true);
  assert.equal(again.stats!.cached, again.stats!.lines);
  assert.equal(again.stats!.synthesised, 0);
  assert.equal(JSON.stringify(again.timeline), tl1);
  assert.equal(fs.readFileSync(again.srt!, 'utf8'), srt1);
});

test('stage with timing "voice" refuses a stale timeline; "auto" falls back to the estimate with a warning', { timeout: 120_000 }, async t => {
  if (skip) return t.skip(skip);
  if (!results.get('demo-neutral')?.ok) return t.skip('demo-neutral voice did not run');
  const copy = path.join(tmp, 'projects', 'demo-neutral');
  fs.cpSync(path.join(ROOT, 'projects', 'demo-neutral'), copy, { recursive: true });
  const pj = JSON.parse(fs.readFileSync(path.join(copy, 'project.json'), 'utf8'));
  pj.narration[0].text = '¿Piensan las máquinas?';
  fs.writeFileSync(path.join(copy, 'project.json'), JSON.stringify(pj));
  const strict = await stageProject(cfg, copy, { timing: 'voice', out: path.join(tmp, 'stage', 'stale') });
  assert.equal(strict.resolve.ok, false);
  assert.ok(strict.resolve.issues.some(i => i.code === 'VOICE_TIMELINE_STALE' && i.severity === 'error'));
  const auto = await stageProject(cfg, copy, { timing: 'auto', out: path.join(tmp, 'stage', 'auto') });
  assert.equal(auto.resolve.ok, true);
  assert.equal(auto.resolve.resolved!.timelineSource, 'estimate');
  assert.ok(auto.resolve.issues.some(i => i.code === 'VOICE_TIMELINE_STALE' && i.severity === 'warning'));
});

test('Edge TTS alternative produces a line (skipped when offline)', { timeout: 180_000 }, async t => {
  if (skip) return t.skip(skip);
  const out = path.join(tmp, 'edge');
  try {
    const [o] = await new EdgeProvider(cfg).synth([{ id: 'e1', spoken: 'Hola, esto es una prueba.', voice: 'es-ES-AlvaroNeural' }], out);
    assert.ok(o!.duration > 0.8);
    assert.ok(readWavInfo(o!.wav).sampleRate >= 16000);
  } catch (e) {
    if (e instanceof VoiceError && e.kind === 'network') return t.skip(`edge-tts unreachable: ${e.message.split('\n')[0]}`);
    throw e;
  }
});

test('provider "file": human-style recordings (padded with silence, other format) are trimmed, checked and timed', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const dir = path.join(tmp, 'projects', 'rec-demo');
  fs.mkdirSync(path.join(dir, 'audio'), { recursive: true });
  // make two "recordings": Kokoro speech with 1.5 s of silence before and 2 s after, stored as 44.1 kHz stereo FLAC
  const texts = { r1: 'Esta frase la grabó una persona.', r2: 'Y esta otra también, con pausas al principio y al final.' };
  const raw = await new KokoroProvider(cfg).synth(Object.entries(texts).map(([id, spoken]) => ({ id, spoken, voice: 'ef_dora', lang: 'es' })), path.join(tmp, 'raw'));
  const assets = [];
  for (const o of raw) {
    const out = path.join(dir, 'audio', `${o.id}.flac`);
    const r = await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', '-i', o.wav, '-af', 'adelay=1500:all=1,apad=pad_dur=2', '-ar', '44100', '-ac', '2', out]);
    assert.ok(r.ok, r.stderr);
    assets.push({ id: `rec-${o.id}`, type: 'audio', path: `audio/${o.id}.flac`, sha256: createHash('sha256').update(fs.readFileSync(out)).digest('hex'), license: { id: 'LicenseRef-Own' }, source: { kind: 'own', author: 'test speaker' } });
  }
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    contract: 'reel.project/v1', id: 'rec-demo', title: 'Grabaciones', language: 'es-ES', output: { width: 1920, height: 1080, fps: 24 }, theme: 'neutral',
    voice: { provider: 'file' }, sections: [{ id: 'a' }],
    narration: Object.entries(texts).map(([id, text]) => ({ id, section: 'a', text, file: `rec-${id}` })), assets,
  }));
  fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify({ contract: 'reel.scenes/v1', project: 'rec-demo', scenes: [{ id: 's', section: 'a', template: 'explainer.title', params: { title: 'Grabaciones' } }] }));
  const r = await runVoice(cfg, dir);
  assert.equal(r.ok, true, JSON.stringify(r.issues, null, 1));
  for (const l of r.manifest!.lines) {
    const original = raw.find(o => o.id === l.id)!.duration;
    assert.equal(l.provider, 'file');
    assert.equal(l.model, 'recording');
    assert.equal(l.voice, 'recording');
    assert.equal((l.params as { trim: boolean }).trim, true);
    assert.equal(l.sampleRate, 24000);
    assert.ok(l.duration < original + 0.4, `${l.id}: silence trimmed (${l.duration} s vs speech ${original} s, padded ${original + 3.5} s)`);
    assert.ok(l.duration > original - 0.3, `${l.id}: speech kept`);
    assert.equal(l.asr!.status, 'ok', `${l.id} heard "${l.asr!.heard}"`);
  }
  const st = await stageProject(cfg, dir, { timing: 'voice', out: path.join(tmp, 'stage', 'rec') });
  assert.equal(st.resolve.ok, true, JSON.stringify(st.resolve.issues));
});
