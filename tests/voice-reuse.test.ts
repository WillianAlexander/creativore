import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { loadConfig } from '../src/config/config.js';
import type { Project } from '../src/contracts/types.js';
import { buildVoiceTimeline, voiceSettingsHash } from '../src/timeline/service.js';
import { runVoice, loadVoiceTimeline, cacheKey } from '../src/voice/pipeline.js';
import { buildStages } from '../src/production/stages.js';
import { identifyVoiceReuse } from '../src/voice/reuse.js';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const wavFixture = () => {
  const b = Buffer.alloc(44 + 24000 * 2 * 3.6);
  b.write('RIFF'); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24000, 24); b.writeUInt32LE(48000, 28); b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(b.length - 44, 40);
  return b;
};

function fixture(t: { after(fn: () => void): void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'voice-reuse-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'project'), source = path.join(dir, 'reuse'), lemo = path.join(root, 'lemo');
  const write = (file: string, data: unknown) => fs.writeFileSync(file, JSON.stringify(data));
  fs.mkdirSync(source, { recursive: true }); fs.mkdirSync(path.join(lemo, 'core', 'tts'), { recursive: true });
  const modelData = Buffer.from('model-fixture'), voicesData = Buffer.from('voices-fixture');
  fs.writeFileSync(path.join(lemo, 'core', 'tts', 'kokoro-v1.0.onnx'), modelData);
  fs.writeFileSync(path.join(lemo, 'core', 'tts', 'voices-v1.0.bin'), voicesData);
  const cfgFile = path.join(root, 'engine.config.json'), config = JSON.parse(fs.readFileSync('engine.config.json', 'utf8'));
  config.lemo.path = lemo; config.paths.build = 'build'; config.paths.cache = 'cache'; write(cfgFile, config);
  const cfg = loadConfig(cfgFile, {}); cfg.lemo.python = path.join(root, 'NO_PROCESS_PERMITTED');
  const project: Project = {
    contract: 'reel.project/v1', id: 'test-reuse', title: 'Jardín', language: 'es-ES', output: { width: 1280, height: 720, fps: 24 }, theme: 'neutral',
    voice: { provider: 'kokoro', voice: 'em_alex', fallback: 'none' }, sections: [{ id: 'intro' }],
    narration: [{ id: 'l1', section: 'intro', text: 'Jardín de lluvia.' }], timing: { sectionLead: 1, sectionTail: 0.8, endHold: 2.6 },
  };
  write(path.join(dir, 'project.json'), project);
  const read = (name: string) => fs.readFileSync(path.join(source, name));
  const ref = (name: string) => ({ path: `reuse/${name}`, sha256: sha(read(name)) });
  const wav = wavFixture(); fs.writeFileSync(path.join(source, 'l1.wav'), wav);
  // CRLF demonstrates copying rather than re-exporting or normalizing.
  fs.writeFileSync(path.join(source, 'original.srt'), '1\r\n00:00:01,000 --> 00:00:04,800\r\nJardín de lluvia.\r\n');
  const model = `kokoro-v1.0@onnx:${sha(modelData).slice(0, 16)}+voices:${sha(voicesData).slice(0, 16)}`;
  const params = { voice: 'em_alex', speed: 0.92, lang: 'es' }, spoken = project.narration[0]!.text;
  const voiceHash = voiceSettingsHash({ provider: 'kokoro', fallback: null, models: [model], voice: 'em_alex', speed: null, lang: 'es', trim: null });
  const old = { ...project, id: 'prior-reuse', timing: { ...project.timing, endHold: 1.719 } };
  const prior = buildVoiceTimeline(old, new Map([['l1', {
    id: 'l1', duration: 3.6, file: 'current/l1.wav', sha256: sha(wav),
    words: [{ w: 'Jardín', t0: 0, t1: 1, source: 'asr' }, { w: 'de', t0: 1.1, t1: 1.5, source: 'asr' }, { w: 'lluvia.', t0: 1.8, t1: 3.4, source: 'asr' }],
  }]]), { voiceHash });
  const line = { id: 'l1', provider: 'kokoro' as const, voice: 'em_alex', model, language: 'es', params, spoken, sourceSha: null };
  const manifest = { contract: 'reel.voice/v1', project: old.id, inputs: prior.inputs, engine: { version: '0.0.1', cacheKey: 2 }, lines: [{
    id: line.id, provider: line.provider, voice: line.voice, model, language: line.language, params, spoken, duration: 3.6, sampleRate: 24000,
    file: 'current/l1.wav', sha256: sha(wav), key: cacheKey({ provider: line.provider, model, voice: line.voice, language: line.language, params, spoken, sourceSha: null }),
  }] };
  write(path.join(source, 'voice.json'), manifest); write(path.join(source, 'timeline.json'), prior);
  const descriptor = { contract: 'reel.voice-reuse/v1', wav: ref('l1.wav'), srt: ref('original.srt'), manifest: ref('voice.json'), timeline: ref('timeline.json') };
  const descriptorFile = path.join(dir, 'voice-reuse.json');write(descriptorFile, descriptor);
  return { dir, root, source, cfg, project, write, ref, descriptor, descriptorFile, manifest, prior };
}

const forbidden = { providerFactory: () => { assert.fail('Unexpected synthesis/provider invocation'); }, asrRunner: async () => { assert.fail('Unexpected ASR invocation'); } };

test('native voice stage tracks the input bundle and publishes evidence as hashed outputs', async t => {
  const f = fixture(t), { stages, paths } = buildStages(f.cfg, f.dir);
  const stage = stages.find(s => s.id === 'voice')!;
  const ctx = { signal: new AbortController().signal, deps: {} };
  const descriptor = await stage.identity(ctx);
  const serialized = JSON.stringify(descriptor.inputs);
  assert.ok(serialized.includes(f.descriptor.wav.sha256));
  assert.ok(serialized.includes(f.descriptor.srt.sha256));
  const entry = await stage.run(ctx); // only the voice callback, not production orchestration
  const out = path.join(paths.build, 'voice');
  assert.ok(entry.outputs.includes(path.join(out, 'reuse.json')));
  assert.ok(entry.outputs.includes(path.join(out, 'voice.json')));
  assert.equal(entry.meta?.reuse, 'verified');
  const proof = JSON.parse(fs.readFileSync(path.join(out, 'reuse.json'), 'utf8'));
  assert.deepEqual(proof.inputs, { wav: f.descriptor.wav, srt: f.descriptor.srt, manifest: f.descriptor.manifest, timeline: f.descriptor.timeline });
  fs.appendFileSync(path.join(f.source, 'original.srt'), '\r\n');
  await assert.rejects(() => stage.identity(ctx), /SHA-256 mismatch/);
  f.descriptor.srt = f.ref('original.srt'); f.write(f.descriptorFile, f.descriptor);
  assert.notDeepEqual(await stage.identity(ctx), descriptor);
  assert.equal(fs.existsSync(path.join(paths.production, 'prepare.lock.json')), false);
});

for (const change of ['removed descriptor', 'modified descriptor', 'changed revision'] as const) {
  test(`identified reuse rejects a ${change} without publishing`, async t => {
    const f = fixture(t), { stages, paths } = buildStages(f.cfg, f.dir);
    const voice = stages.find(s => s.id === 'voice')!;
    const ctx = { signal: new AbortController().signal, deps: {} };
    await voice.identity(ctx);
    if (change === 'removed descriptor') fs.unlinkSync(f.descriptorFile);
    else if (change === 'modified descriptor') fs.appendFileSync(f.descriptorFile, '\n');
    else f.write(path.join(f.dir, 'project.json'), { ...f.project, title: 'Nueva revisión' });
    await assert.rejects(() => voice.run(ctx), /verified reuse (descriptor|project revision) changed/);
    assert.equal(fs.existsSync(path.join(paths.build, 'voice')), false);
    assert.equal(fs.existsSync(path.join(paths.production, 'prepare.lock.json')), false);
  });
}

test('identified reuse consumes retained verified bytes even when original resource files change', async t => {
  const f = fixture(t), { stages, paths } = buildStages(f.cfg, f.dir);
  const voice = stages.find(s => s.id === 'voice')!;
  const ctx = { signal: new AbortController().signal, deps: {} };
  const identified = await voice.identity(ctx);
  const original = new Map(['l1.wav', 'original.srt'].map(fName => [fName, fs.readFileSync(path.join(f.source, fName))]));
  for (const file of ['l1.wav', 'original.srt', 'voice.json', 'timeline.json']) fs.writeFileSync(path.join(f.source, file), 'changed after identification');
  const result = await voice.run(ctx);
  const destination = path.join(paths.build, 'voice');
  assert.deepEqual(fs.readFileSync(path.join(destination, 'current/l1.wav')), original.get('l1.wav'));
  assert.deepEqual(fs.readFileSync(path.join(destination, 'subtitles_es.srt')), original.get('original.srt'));
  const evidence = JSON.parse(fs.readFileSync(path.join(destination, 'reuse.json'), 'utf8'));
  const inputs = identified.inputs as { reuse: object };
  assert.deepEqual(evidence.identity, inputs.reuse);
  assert.deepEqual(result.meta?.reuseIdentity, inputs.reuse);
});

test('a provenance mismatch against the identified stage is rejected before publication', async t => {
  const f = fixture(t), snapshot = await identifyVoiceReuse(f.cfg, f.dir, f.project);
  assert.ok(snapshot);
  assert.ok(Object.isFrozen(snapshot.identity.inputs.wav));
  const identity = snapshot.identity;
  const expected = { ...identity, inputs: { ...identity.inputs, wav: { ...identity.inputs.wav, sha256: '0'.repeat(64) } } };
  const result = await runVoice(f.cfg, f.dir, { ...forbidden, identifiedReuse: { snapshot, expected } });
  assert.equal(result.ok, false);
  assert.match(result.issues[0]!.message, /provenance does not match/);
  assert.equal(fs.existsSync(path.join(f.cfg.paths.build, f.project.id, 'voice')), false);
});

test('an explicitly identified default decision does not adopt a late descriptor', async t => {
  const f = fixture(t);
  const descriptor = fs.readFileSync(f.descriptorFile);
  fs.unlinkSync(f.descriptorFile);
  assert.equal(await identifyVoiceReuse(f.cfg, f.dir, f.project), null);
  fs.writeFileSync(f.descriptorFile, descriptor);
  let defaultCalls = 0;
  const result = await runVoice(f.cfg, f.dir, {
    identifiedReuse: null,
    providerFactory: () => { defaultCalls++; throw new Error('stop before any process'); },
  });
  assert.equal(defaultCalls, 1);
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues.map(issue => issue.code), ['VOICE_CONFIG']);
  assert.equal(fs.existsSync(path.join(f.cfg.paths.build, f.project.id, 'voice')), false);
});

test('explicit reuse preserves WAV and CRLF SRT, resolves eight seconds without invoking external processes', async t => {
  const f = fixture(t);
  const originalWav = fs.readFileSync(path.join(f.source, 'l1.wav')), originalSrt = fs.readFileSync(path.join(f.source, 'original.srt'));
  const r = await runVoice(f.cfg, f.dir, forbidden);
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.stats?.synthesised, 0); assert.equal(r.timeline?.dur, 8);
  assert.equal(r.timeline?.lines[0]?.audio?.duration, 3.6);
  assert.deepEqual(fs.readFileSync(path.join(r.voiceDir!, 'current/l1.wav')), originalWav);
  assert.deepEqual(fs.readFileSync(r.srt!), originalSrt);
  assert.deepEqual(fs.readFileSync(path.join(f.source, 'l1.wav')), originalWav);
  assert.deepEqual(fs.readFileSync(path.join(f.source, 'original.srt')), originalSrt);
  assert.deepEqual(loadVoiceTimeline(f.cfg, f.project).timeline, r.timeline);
});

for (const kind of ['hash', 'missing', 'traversal', 'absolute', 'symlink', 'directory', 'voice', 'language', 'params', 'script', 'wrong cues'] as const) {
  test(`reuse rejects ${kind} before publishing outputs and without fallback`, async t => {
    const f = fixture(t), { descriptor: d } = f;
    switch (kind) {
      case 'hash': d.wav.sha256 = 'f'.repeat(64); break;
      case 'missing': fs.unlinkSync(path.join(f.source, 'original.srt')); break;
      case 'traversal': d.wav.path = '../external.wav'; break;
      case 'absolute': d.wav.path = path.join(f.source, 'l1.wav'); break;
      case 'symlink': fs.symlinkSync('l1.wav', path.join(f.source, 'link.wav')); d.wav.path = 'reuse/link.wav'; break;
      case 'directory': d.wav.path = 'reuse'; break;
      case 'voice': f.manifest.lines[0]!.voice = 'other'; break;
      case 'language': f.manifest.lines[0]!.language = 'en-us'; break;
      case 'params': f.manifest.lines[0]!.params = { voice: 'em_alex', speed: 1.25, lang: 'es' }; break;
      case 'script': f.manifest.lines[0]!.spoken = 'Otro guion.'; break;
      case 'wrong cues': fs.writeFileSync(path.join(f.source, 'original.srt'), '1\n00:00:01,000 --> 00:00:04,800\nOtro guion.\n'); d.srt = f.ref('original.srt'); break;
    }
    if (['voice', 'language', 'params', 'script'].includes(kind)) {
      f.write(path.join(f.source, 'voice.json'), f.manifest); d.manifest = f.ref('voice.json');
    }
    f.write(f.descriptorFile, d);
    const r = await runVoice(f.cfg, f.dir, forbidden);
    assert.equal(r.ok, false); assert.deepEqual(r.issues.map(i => i.code), ['VOICE_REUSE_INVALID']);
    assert.equal(fs.existsSync(path.join(f.cfg.paths.build, f.project.id, 'voice')), false);
  });
}
