// Voice layer without real TTS/ASR: text normalisation, alignment, WAV reading, timeline service, and the voice
// pipeline with a fake provider and fake speech check (cache, fallback, manifest, staleness, SRT).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { schemaValidator } from '../src/contracts/registry.js';
import type { Project } from '../src/contracts/types.js';
import { buildVoiceTimeline, cutCues, narrationHash } from '../src/timeline/service.js';
import { alignWords } from '../src/voice/align.js';
import { parseAsrStdout } from '../src/voice/asr.js';
import { cacheKey, CACHE_KEY_VERSION, loadVoiceTimeline, runVoice } from '../src/voice/pipeline.js';
import { VoiceError, providerLang, type ProviderName, type SynthRequest, type VoiceProvider } from '../src/voice/providers.js';
import { englishNumber, normalizeForMatch, spanishNumber, textSimilarity } from '../src/voice/text.js';
import { readWavInfo } from '../src/voice/wav.js';
import { ROOT } from './helpers.js';

// ---------- text ----------

test('numbers are spelled out in Spanish and English', () => {
  assert.equal(spanishNumber(1950), 'mil novecientos cincuenta');
  assert.equal(spanishNumber(21), 'veintiuno');
  assert.equal(spanishNumber(100), 'cien');
  assert.equal(spanishNumber(1000000), 'un millon');
  assert.equal(spanishNumber(2017), 'dos mil diecisiete');
  assert.equal(spanishNumber(70), 'setenta');
  assert.equal(englishNumber(1950), 'nineteen fifty');
  assert.equal(englishNumber(175), 'one hundred seventy five');
  assert.equal(englishNumber(2017), 'two thousand seventeen');
  assert.equal(englishNumber(1905), 'nineteen oh five');
});

test('normalisation ignores case, accents, punctuation and thousands separators', () => {
  assert.equal(normalizeForMatch('¿Pueden PENSAR las máquinas?', 'es'), 'pueden pensar las maquinas');
  assert.equal(normalizeForMatch('En 1.000.000 de casos', 'es-ES'), 'en un millon de casos');
  assert.equal(normalizeForMatch('1,000 steps', 'en'), 'one thousand steps');
  assert.equal(normalizeForMatch("it's well-known", 'en'), 'it s well known');
});

test('text similarity: digits vs words, accents and small slips pass; different sentences fail', () => {
  assert.equal(textSimilarity('En los años setenta', 'En los años 70', 'es'), 1);
  assert.equal(textSimilarity('Kaspárov', 'Kasparov', 'es'), 1);
  assert.ok(textSimilarity('Esas herramientas llegaron con Alan Turing.', 'Esas herramientas llegaron con Alan Turin.', 'es') >= 0.85);
  assert.ok(textSimilarity('A neural network learns by making mistakes.', 'The weather is nice today.', 'en') < 0.5);
  assert.equal(textSimilarity('', '', 'en'), 1);
});

// ---------- alignment ----------

test('alignment: equal words keep recogniser times; renamed and missing words are interpolated in order', () => {
  const heard = [{ w: 'En', t0: 0.1, t1: 0.3 }, { w: '1950,', t0: 0.3, t1: 1.2 }, { w: 'Turin', t0: 1.3, t1: 1.7 }, { w: 'propuso', t0: 1.8, t1: 2.3 }, { w: 'juego.', t0: 2.6, t1: 3.0 }];
  const out = alignWords(['En', '1950,', 'Turing', 'propuso', 'un', 'juego.'], heard, 3.2, 'es');
  assert.deepEqual(out.map(w => w.source), ['asr', 'asr', 'asr', 'asr', 'interpolated', 'asr']);
  assert.equal(out[2]!.t0, 1.3, '"Turing" ≈ "Turin"');
  assert.ok(out[4]!.t0 >= out[3]!.t1 && out[4]!.t1 <= out[5]!.t0, 'interpolated word sits between its neighbours');
  for (let i = 1; i < out.length; i++) assert.ok(out[i]!.t0 >= out[i - 1]!.t0, 'monotonic');
});

test('alignment without recogniser words spreads the line by word length', () => {
  const out = alignWords(['uno', 'dos', 'tresss'], [], 6, 'es');
  assert.ok(out.every(w => w.source === 'interpolated'));
  assert.equal(out[0]!.t0, 0);
  assert.equal(out[2]!.t1, 6);
  assert.ok(out[2]!.t1 - out[2]!.t0 > out[0]!.t1 - out[0]!.t0, 'longer word, longer time');
  assert.deepEqual(alignWords([], [], 1, 'es'), []);
});

test('asr_check.py output lines are parsed', () => {
  const m = parseAsrStdout('noise\nmismatches: 1 (lang=es, model=small)');
  assert.equal(m.size, 0);
  // real format: print('OK  ' or 'DIFF', id, '|', …) → "OK   s01 | …" (three spaces after OK)
  const m2 = parseAsrStdout('OK   s01 | Hola. → Hola.\nDIFF s02 | En 1950 → En mil   (similar 0.8)');
  assert.equal(m2.get('s01'), 'Hola.');
  assert.equal(m2.get('s02'), 'En mil');
});

// ---------- wav ----------

function writeWav(file: string, seconds: number, rate = 24000): void {
  const n = Math.round(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

test('WAV header reader returns rate and exact duration; rejects non-WAV files', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-wav-'));
  try {
    writeWav(path.join(d, 'a.wav'), 1.5, 24000);
    const i = readWavInfo(path.join(d, 'a.wav'));
    assert.equal(i.sampleRate, 24000);
    assert.equal(i.channels, 1);
    assert.equal(i.duration, 1.5);
    fs.writeFileSync(path.join(d, 'b.wav'), 'not audio at all');
    assert.throws(() => readWavInfo(path.join(d, 'b.wav')), /not a RIFF/);
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

// ---------- timeline service ----------

const demo = (): Project => JSON.parse(fs.readFileSync(path.join(ROOT, 'projects', 'demo-neutral', 'project.json'), 'utf8'));

test('subtitle cues respect the character budget and prefer clause breaks', () => {
  const words = 'Esta es una frase bastante larga, que debería partirse en dos subtítulos distintos para leerse bien.'.split(' ').map((w, i) => ({ w, t0: i, t1: i + 0.8 }));
  const cues = cutCues(words, 30, 1);
  assert.ok(cues.length >= 3);
  for (const c of cues) assert.ok(c.text.length <= 30 || !c.text.includes(' '), c.text);
  assert.equal(cues.map(c => c.text).join(' '), words.map(w => w.w).join(' '), 'no word lost or reordered');
  assert.equal(cues[0]!.t0, 0);
});

test('voice timeline: real durations, section layout, words, audio refs, cues and inputs hash', () => {
  const p = demo();
  const voiced = new Map(p.narration.map((l, i) => [l.id, {
    id: l.id, duration: 2 + i * 0.5, file: `current/${l.id}.wav`, sha256: 'a'.repeat(64),
    words: alignWords(l.text.split(' '), [], 2 + i * 0.5, p.language),
  }]));
  const t = buildVoiceTimeline(p, voiced, { voiceHash: 'b'.repeat(64) });
  assert.equal(schemaValidator('timeline', 1)(t), true);
  assert.equal(t.source, 'voice');
  for (const l of t.lines) {
    assert.equal(Math.round((l.t1 - l.t0) * 1000) / 1000, voiced.get(l.id)!.duration, `${l.id} length = audio length`);
    assert.equal(l.words!.length, p.narration.find(n => n.id === l.id)!.text.split(' ').length);
    assert.ok(l.words!.every(w => w.t0 >= l.t0 - 1e-9 && w.t1 <= l.t1 + 1e-9));
  }
  assert.equal(t.inputs!.narration, narrationHash(p));
  const joined = t.subtitles.map(c => c.text).join(' ');
  assert.equal(joined, p.narration.map(l => l.text).join(' '), 'subtitles are exactly the narration');
  for (let i = 1; i < t.subtitles.length; i++) assert.ok(t.subtitles[i]!.t0 >= t.subtitles[i - 1]!.t1);
});

test('sections snap to the bar grid when timing.snapToBar and music.bpm are set', () => {
  const p = demo();
  p.timing = { ...p.timing, snapToBar: true };
  p.music = { preset: 'none', bpm: 120 };
  const voiced = new Map(p.narration.map(l => [l.id, { id: l.id, duration: 1.3, file: `current/${l.id}.wav`, sha256: 'a'.repeat(64), words: [] }]));
  const t = buildVoiceTimeline(p, voiced, { voiceHash: 'c'.repeat(64) });
  for (const s of t.sections.slice(1)) assert.equal(Math.round((s.t0 / 2) * 1000) % 1000, 0, `${s.id} starts on a 2 s bar`);
});

test('the narration hash changes with the words, not with scene layout', () => {
  const p = demo();
  const h = narrationHash(p);
  const q = demo();
  q.title = 'Another title';
  assert.equal(narrationHash(q), h);
  q.narration[0]!.text = 'Otra frase.';
  assert.notEqual(narrationHash(q), h);
});

test('Kokoro language codes come from the project language', () => {
  assert.equal(providerLang('kokoro', 'es-ES'), 'es');
  assert.equal(providerLang('kokoro', 'en-US'), 'en-us');
  assert.equal(providerLang('kokoro', 'en-GB'), 'en-gb');
  assert.equal(providerLang('kokoro', 'es-ES', 'es'), 'es');
  assert.equal(providerLang('edge', 'es-ES'), undefined);
});

// ---------- pipeline with fakes ----------

class FakeProvider implements VoiceProvider {
  calls: string[][] = [];
  constructor(readonly name: ProviderName, private readonly fail?: VoiceError['kind'], private readonly modelId = `${name}-fake@1`) {}
  async model() {
    return this.modelId;
  }
  params(l: SynthRequest) {
    return { speed: l.speed ?? 1, ...(l.lang ? { lang: l.lang } : {}) };
  }
  async synth(lines: SynthRequest[], outDir: string) {
    this.calls.push(lines.map(l => l.id));
    if (this.fail) throw new VoiceError(this.name, this.fail, `${this.name} down`);
    return lines.map(l => {
      const wav = path.join(outDir, `${l.id}.wav`);
      const seconds = 0.5 + l.spoken.split(' ').length * 0.3;
      writeWav(wav, seconds);
      return { id: l.id, wav, duration: seconds, sampleRate: 24000 };
    });
  }
}

function sandbox(): { cfg: EngineConfig; project: string; done(): void } {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-voice-'));
  const cfgFile = path.join(d, 'engine.config.json');
  const base = JSON.parse(fs.readFileSync(path.join(ROOT, 'engine.config.json'), 'utf8'));
  base.lemo.path = path.join(ROOT, '..', 'lemo-opuscar');
  base.paths = { projects: 'projects', templates: path.join(ROOT, 'templates'), themes: path.join(ROOT, 'themes'), build: 'build', out: 'out', cache: 'build/.cache' };
  fs.writeFileSync(cfgFile, JSON.stringify(base));
  fs.cpSync(path.join(ROOT, 'projects', 'demo-neutral'), path.join(d, 'projects', 'demo-neutral'), { recursive: true });
  const cfg = loadConfig(cfgFile, {});
  // the real per-OS Python (when configured) lets srt.py run; otherwise SRT_FAILED is reported and tolerated
  const real = loadConfig(path.join(ROOT, 'engine.config.json'));
  cfg.lemo.python = real.lemo.python;
  return { cfg, project: path.join(d, 'projects', 'demo-neutral'), done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

const noAsr = async () => ({ ran: false, error: 'disabled in test', language: 'es', model: 'none', lines: [] });

test('pipeline: synthesises every line, writes manifest + timeline, then serves from cache', async () => {
  const s = sandbox();
  try {
    const kokoro = new FakeProvider('kokoro');
    const factory = (n: ProviderName) => (n === 'kokoro' ? kokoro : new FakeProvider(n));
    const r1 = await runVoice(s.cfg, s.project, { providerFactory: factory, asrRunner: noAsr });
    // srt.py needs the real Lemo Python; without it SRT_FAILED is the only error allowed here
    const errors1 = r1.issues.filter(i => i.severity === 'error').map(i => i.code);
    assert.ok(errors1.every(c => c === 'SRT_FAILED'), JSON.stringify(r1.issues));
    assert.equal(kokoro.calls.length, 1);
    assert.equal(kokoro.calls[0]!.length, 8);
    assert.equal(r1.stats!.synthesised, 8);
    assert.equal(schemaValidator('voice', 1)(r1.manifest), true);
    assert.ok(fs.existsSync(path.join(r1.voiceDir!, 'voice.json')));
    assert.ok(fs.existsSync(path.join(r1.voiceDir!, 'timeline.json')));
    for (const l of r1.manifest!.lines) {
      assert.ok(fs.existsSync(path.join(r1.voiceDir!, l.file)));
      assert.equal(l.provider, 'kokoro');
      assert.equal(l.voice, 'em_alex');
      assert.equal(l.asr!.status, 'skipped');
    }
    const r2 = await runVoice(s.cfg, s.project, { providerFactory: factory, asrRunner: noAsr });
    assert.equal(kokoro.calls.length, 1, 'second run uses the cache');
    assert.equal(r2.stats!.cached, 8);
    assert.deepEqual(r2.timeline!.lines.map(l => [l.t0, l.t1]), r1.timeline!.lines.map(l => [l.t0, l.t1]), 'reproducible');
    // only the changed line is synthesised again
    const pj = JSON.parse(fs.readFileSync(path.join(s.project, 'project.json'), 'utf8'));
    pj.narration[3].text = 'Siguió un taller en Dartmouth.';
    fs.writeFileSync(path.join(s.project, 'project.json'), JSON.stringify(pj));
    const r3 = await runVoice(s.cfg, s.project, { providerFactory: factory, asrRunner: noAsr });
    assert.deepEqual(kokoro.calls[1], ['m2']);
    assert.equal(r3.stats!.synthesised, 1);
  } finally {
    s.done();
  }
});

test('pipeline: a provider outage falls back (warning, lines marked); an input error does not', async () => {
  const s = sandbox();
  try {
    const edge = new FakeProvider('edge');
    const r = await runVoice(s.cfg, s.project, { providerFactory: n => (n === 'kokoro' ? new FakeProvider('kokoro', 'unavailable') : edge), asrRunner: noAsr });
    assert.ok(r.issues.some(i => i.code === 'VOICE_FALLBACK' && i.severity === 'warning'));
    assert.equal(edge.calls[0]!.length, 8);
    for (const l of r.manifest!.lines) {
      assert.equal(l.provider, 'edge');
      assert.equal(l.fallbackFrom, 'kokoro');
      assert.equal(l.voice, 'es-ES-AlvaroNeural', 'engine default edge voice for Spanish');
    }
    const s2 = sandbox();
    try {
      const bad = await runVoice(s2.cfg, s2.project, { providerFactory: n => new FakeProvider(n, n === 'kokoro' ? 'input' : undefined), asrRunner: noAsr });
      assert.equal(bad.ok, false);
      assert.ok(bad.issues.some(i => i.code === 'VOICE_FAILED'));
    } finally {
      s2.done();
    }
  } finally {
    s.done();
  }
});

test('pipeline: speech check feeds word times and flags mismatches by policy', async () => {
  const s = sandbox();
  try {
    const asr = async (_c: EngineConfig, lines: Array<{ id: string; expected: string }>) => ({
      ran: true, language: 'es', model: 'fake',
      lines: lines.map(l => {
        const words = l.expected.split(' ').map((w, k) => ({ w, t0: 0.1 + k * 0.3, t1: 0.35 + k * 0.3 }));
        const wrong = l.id === 'h1';
        return { id: l.id, heard: wrong ? 'algo completamente distinto' : l.expected, score: wrong ? 0.1 : 1, status: (wrong ? 'mismatch' : 'ok') as 'ok' | 'mismatch', words };
      }),
    });
    const r = await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n), asrRunner: asr });
    assert.ok(r.issues.some(i => i.code === 'ASR_MISMATCH' && i.severity === 'warning' && i.pointer === '/narration/5'));
    const line = r.timeline!.lines.find(l => l.id === 'i1')!;
    assert.ok(line.words!.every(w => w.source === 'asr'));
    assert.equal(line.words![0]!.t0, Math.round((line.t0 + 0.1) * 1000) / 1000);
    assert.equal(r.manifest!.asr!.mismatches, 1);
    // policy "fail" turns the mismatch into an error and writes nothing new
    const pj = JSON.parse(fs.readFileSync(path.join(s.project, 'project.json'), 'utf8'));
    pj.voice.asr = { policy: 'fail' };
    fs.writeFileSync(path.join(s.project, 'project.json'), JSON.stringify(pj));
    const f = await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n), asrRunner: asr });
    assert.equal(f.ok, false);
    assert.ok(f.issues.some(i => i.code === 'ASR_MISMATCH' && i.severity === 'error'));
  } finally {
    s.done();
  }
});

test('a saved voice timeline is used only while narration and audio are unchanged', async () => {
  const s = sandbox();
  try {
    await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n), asrRunner: noAsr });
    const p = JSON.parse(fs.readFileSync(path.join(s.project, 'project.json'), 'utf8')) as Project;
    assert.equal(loadVoiceTimeline(s.cfg, p).reason, null);
    const changed = { ...p, narration: p.narration.map((l, i) => (i === 0 ? { ...l, text: 'Cambiado.' } : l)) };
    assert.equal(loadVoiceTimeline(s.cfg, changed).reason, 'stale');
    fs.appendFileSync(path.join(s.cfg.paths.build, 'demo-neutral', 'voice', 'current', 'i1.wav'), 'x');
    assert.equal(loadVoiceTimeline(s.cfg, p).reason, 'stale', 'audio bytes changed');
    fs.rmSync(path.join(s.cfg.paths.build, 'demo-neutral', 'voice', 'timeline.json'));
    assert.equal(loadVoiceTimeline(s.cfg, p).reason, 'missing');
  } finally {
    s.done();
  }
});

// ---------- phase 3 adjustments: traceability, cache keys, approximate alignment, v1 compatibility ----------

test('cache key changes with text, provider, model, voice, language and every parameter', () => {
  const base = { provider: 'kokoro' as const, model: 'kokoro-v1.0@onnx:aa+voices:bb', voice: 'em_alex', language: 'es', params: { speed: 0.92, lang: 'es' }, spoken: 'Hola.', sourceSha: null };
  const k = cacheKey(base);
  assert.equal(cacheKey({ ...base }), k, 'stable');
  const variants = [
    { ...base, spoken: 'Hola' },
    { ...base, provider: 'edge' as const },
    { ...base, model: 'kokoro-v1.1@onnx:cc+voices:bb' },
    { ...base, voice: 'ef_dora' },
    { ...base, language: 'en-us' },
    { ...base, params: { speed: 1.0, lang: 'es' } },
    { ...base, params: { speed: 0.92, lang: 'es', extra: true } },
    { ...base, sourceSha: 'f'.repeat(64) },
  ];
  const keys = new Set([k, ...variants.map(cacheKey)]);
  assert.equal(keys.size, variants.length + 1);
  assert.equal(CACHE_KEY_VERSION, 2);
});

test('voice.json records provider, model, voice, language and exact parameters per line', async () => {
  const s = sandbox();
  try {
    const r = await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n), asrRunner: noAsr });
    assert.deepEqual(r.manifest!.engine, { version: '0.0.1', cacheKey: 2 });
    for (const l of r.manifest!.lines) {
      assert.equal(l.provider, 'kokoro');
      assert.equal(l.model, 'kokoro-fake@1');
      assert.equal(l.voice, 'em_alex');
      assert.equal(l.language, 'es');
      assert.deepEqual(l.params, { speed: 1, lang: 'es' });
    }
    // a new model version invalidates the cache
    const again = await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n, undefined, `${n}-fake@2`), asrRunner: noAsr });
    assert.equal(again.stats!.synthesised, 8, 'model change → new audio');
  } finally {
    s.done();
  }
});

test('without speech recognition, alignment is marked approximate per line and reported', async () => {
  const s = sandbox();
  try {
    const r = await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n), asrRunner: noAsr });
    assert.ok(r.timeline!.lines.every(l => l.alignment === 'approximate'));
    assert.ok(r.manifest!.lines.every(l => l.alignment === 'approximate'));
    const w = r.issues.find(i => i.code === 'ALIGNMENT_APPROXIMATE')!;
    assert.equal(w.severity, 'warning');
    assert.match(w.message, /speech check unavailable/);
    const off = await runVoice(s.cfg, s.project, { providerFactory: n => new FakeProvider(n), noAsr: true });
    assert.match(off.issues.find(i => i.code === 'ALIGNMENT_APPROXIMATE')!.message, /speech check disabled/);
  } finally {
    s.done();
  }
});

test('v1 compatibility: documents written before these optional fields still validate', () => {
  const oldTimeline = {
    contract: 'reel.timeline/v1', project: 'p', source: 'voice', dur: 3,
    sections: [{ id: 'a', t0: 0, t1: 3 }],
    lines: [{ id: 'l1', section: 'a', t0: 1, t1: 2, text: 'Hola.', words: [{ w: 'Hola.', t0: 1, t1: 2, source: 'asr' }], audio: { file: 'current/l1.wav', sha256: 'a'.repeat(64), duration: 1 } }],
    subtitles: [{ t0: 1, t1: 2.4, text: 'Hola.', line: 'l1' }],
    inputs: { narration: 'b'.repeat(64), voice: 'c'.repeat(64) },
  };
  assert.equal(schemaValidator('timeline', 1)(oldTimeline), true);
  const estimateTimeline = { contract: 'reel.timeline/v1', project: 'p', source: 'estimate', dur: 3, sections: [], lines: [], subtitles: [] };
  assert.equal(schemaValidator('timeline', 1)(estimateTimeline), true);
  const oldVoice = {
    contract: 'reel.voice/v1', project: 'p', inputs: { narration: 'b'.repeat(64), voice: 'c'.repeat(64) },
    lines: [{ id: 'l1', provider: 'kokoro', voice: 'em_alex', key: 'd'.repeat(64), file: 'current/l1.wav', sha256: 'a'.repeat(64), duration: 1, sampleRate: 24000, spoken: 'Hola.', cached: false, asr: { status: 'ok', heard: 'Hola.', score: 1 } }],
    asr: { enabled: true, model: 'small', language: 'es', policy: 'warn', mismatches: 0 },
  };
  assert.equal(schemaValidator('voice', 1)(oldVoice), true);
});
