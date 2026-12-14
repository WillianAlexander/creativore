// Clip module logic that needs no audio or video tools: contract, script writing and reuse, narration placement,
// subtitle cues and files, the mix plan and the final FFmpeg command.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config/config.js';
import { buildClipMix } from '../src/clip/audio.js';
import { loadClip, type Clip } from '../src/clip/contract.js';
import { cuesFromTranscript, cuesFromLines, placeNarration, type SpokenLine } from '../src/clip/place.js';
import { finalArgs } from '../src/clip/render.js';
import { resolveScript, systemPrompt, wordBudget, type ScriptProvider } from '../src/clip/script.js';
import { assColor, buildAss, buildSrt, parseSrt, wrapRows } from '../src/clip/subtitles.js';
import { ROOT } from './helpers.js';

const cfg = loadConfig(path.join(ROOT, 'engine.config.json'));

function clipDir(clip: Record<string, unknown>, files: Record<string, string> = { 'in.mp4': 'x' }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-clip-'));
  fs.writeFileSync(path.join(dir, 'clip.json'), JSON.stringify(clip));
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), body);
  return dir;
}

const base = { contract: 'reel.clip/v1', id: 'promo', video: 'in.mp4', language: 'es-ES' };

test('clip contract: a transcribe clip needs only the video', () => {
  const r = loadClip(clipDir({ ...base, mode: 'transcribe' }));
  assert.equal(r.ok, true, JSON.stringify(r.issues));
  assert.equal(r.clip!.mode, 'transcribe');
});

test('clip contract: unknown fields, a missing video and a missing music file are errors', () => {
  assert.equal(loadClip(clipDir({ ...base, mode: 'transcribe', colour: 'red' })).ok, false);
  const noVideo = loadClip(clipDir({ ...base, mode: 'transcribe' }, {}));
  assert.deepEqual(noVideo.issues.map(i => i.code), ['CLIP_VIDEO_MISSING']);
  const noMusic = loadClip(clipDir({ ...base, mode: 'transcribe', music: { file: 'song.mp3' } }));
  assert.deepEqual(noMusic.issues.map(i => i.code), ['CLIP_MUSIC_MISSING']);
});

test('clip contract: narrate needs a brief or a script already written', () => {
  assert.deepEqual(loadClip(clipDir({ ...base, mode: 'narrate' })).issues.map(i => i.code), ['CLIP_NO_BRIEF']);
  assert.equal(loadClip(clipDir({ ...base, mode: 'narrate', script: { prompt: 'Vendé el café.' } })).ok, true);
  assert.equal(loadClip(clipDir({ ...base, mode: 'narrate' }, { 'in.mp4': 'x', 'script.json': '{}' })).ok, true);
  assert.deepEqual(loadClip(clipDir({ ...base, mode: 'narrate', script: { promptFile: 'brief.txt' } })).issues.map(i => i.code), ['CLIP_BRIEF_MISSING']);
});

test('word budget grows with the length of the clip and shrinks when the voice is slower', () => {
  assert.ok(wordBudget(60) > wordBudget(30));
  assert.ok(wordBudget(60) >= 100 && wordBudget(60) <= 135, String(wordBudget(60)));
  assert.ok(wordBudget(60, 0.8) < wordBudget(60));
  assert.equal(wordBudget(1), 0);
});

test('system prompt states the language, the word budget and the length of the clip', () => {
  const s = systemPrompt({ language: 'es-ES', duration: 42.4, maxWords: 80 });
  assert.match(s, /es-ES/);
  assert.match(s, /80 words/);
  assert.match(s, /42 seconds/);
});

function fakeProvider(lines: string[], calls: { n: number; last?: Parameters<ScriptProvider['write']>[0] }): ScriptProvider {
  return {
    name: 'fake',
    defaultModel: 'fake-1',
    async write(req) {
      calls.n++;
      calls.last = req;
      return { lines, model: req.model };
    },
  };
}

test('script: written once from the brief, then reused, edits included, until the brief changes', async () => {
  const dir = clipDir({ ...base, mode: 'narrate', script: { prompt: 'Vendé el café.' } });
  const clip = loadClip(dir).clip!;
  const calls = { n: 0 } as { n: number; last?: Parameters<ScriptProvider['write']>[0] };
  const provider = fakeProvider(['  Primera línea. ', '', 'Segunda línea.'], calls);
  const a = await resolveScript(dir, clip, 30, { provider });
  assert.equal(a.reused, false);
  assert.deepEqual(a.script.lines, [{ id: 'n01', text: 'Primera línea.' }, { id: 'n02', text: 'Segunda línea.' }]);
  assert.equal(calls.last!.prompt, 'Vendé el café.');
  assert.equal(calls.last!.maxWords, wordBudget(30));

  // a hand edit survives the next run
  const file = path.join(dir, 'script.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.lines[0].text = 'Primera línea, corregida.';
  fs.writeFileSync(file, JSON.stringify(saved));
  const b = await resolveScript(dir, clip, 30, { provider });
  assert.equal(b.reused, true);
  assert.equal(b.script.lines[0]!.text, 'Primera línea, corregida.');
  assert.equal(calls.n, 1);

  // a new brief rewrites it; so does --rewrite
  const c = await resolveScript(dir, { ...clip, script: { prompt: 'Otro encargo.' } }, 30, { provider });
  assert.equal(c.reused, false);
  const d = await resolveScript(dir, { ...clip, script: { prompt: 'Otro encargo.' } }, 30, { provider, rewrite: true });
  assert.equal(d.reused, false);
  assert.equal(calls.n, 3);
});

test('script: a manual script is never rewritten, and an empty answer is an error', async () => {
  const dir = clipDir({ ...base, mode: 'narrate', script: { prompt: 'x' } });
  const clip = loadClip(dir).clip!;
  fs.writeFileSync(path.join(dir, 'script.json'), JSON.stringify({ contract: 'reel.script/v1', clip: 'promo', source: 'manual', lines: [{ id: 'a', text: 'Hola.' }] }));
  const calls = { n: 0 };
  const r = await resolveScript(dir, clip, 30, { provider: fakeProvider(['no'], calls) });
  assert.equal(r.reused, true);
  assert.equal(calls.n, 0);
  fs.rmSync(path.join(dir, 'script.json'));
  await assert.rejects(resolveScript(dir, clip, 30, { provider: fakeProvider(['', ' '], calls) }), /no narration lines/);
});

const spoken = (id: string, duration: number, words: string[]): SpokenLine => ({
  id, text: words.join(' '), duration, file: `${id}.wav`,
  words: words.map((w, i) => ({ w, t0: (duration / words.length) * i, t1: (duration / words.length) * (i + 1) })),
});

test('placement: lines are spread over the clip, in order, without overlapping', () => {
  const lines = [spoken('a', 4, ['uno', 'dos']), spoken('b', 5, ['tres', 'cuatro']), spoken('c', 3, ['cinco'])];
  const r = placeNarration(lines, 20);
  assert.equal(r.ok, true);
  const p = r.lines;
  assert.ok(p[0]!.t0 >= 0.3);
  for (let i = 1; i < p.length; i++) assert.ok(p[i]!.t0 >= p[i - 1]!.t1 + 0.2, `gap before ${p[i]!.id}`);
  assert.ok(p[2]!.t1 <= 20 - 0.5);
  // word times move with their line
  assert.equal(p[1]!.words[0]!.t0, p[1]!.t0);
  assert.ok(Math.abs(p[1]!.words[1]!.t1 - p[1]!.t1) < 1e-6);
});

test('placement: pauses are capped, so a short narration is not stretched over a long clip', () => {
  const r = placeNarration([spoken('a', 2, ['uno']), spoken('b', 2, ['dos'])], 120);
  assert.ok(r.lines[1]!.t0 - r.lines[0]!.t1 <= 2.5);
});

test('placement: a narration longer than the clip is reported with the seconds it needs', () => {
  const r = placeNarration([spoken('a', 8, ['uno']), spoken('b', 8, ['dos'])], 12);
  assert.equal(r.ok, false);
  assert.ok(r.needed > 16 && r.needed < 19, String(r.needed));
});

test('cues: cut from word times, held for reading, never into the next cue', () => {
  const placed = placeNarration([spoken('a', 3, 'Esta es una línea bastante larga que no cabe en un solo cartel de subtítulos, seguro.'.split(' ')), spoken('b', 1, ['Fin.'])], 10).lines;
  const cues = cuesFromLines(placed, 10, { maxChars: 24, maxRows: 2 });
  assert.ok(cues.length >= 3);
  for (const c of cues) assert.ok(c.text.length <= 48 + 12, c.text);
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i]!.t0 >= cues[i - 1]!.t1, 'no overlap');
  assert.ok(cues.at(-1)!.t1 <= 10);
});

test('transcript cues: a long pause or the end of a sentence starts a new cue', () => {
  const words = [
    { w: 'Hola', t0: 1, t1: 1.3 }, { w: 'a', t0: 1.3, t1: 1.4 }, { w: 'todos.', t0: 1.4, t1: 1.9 },
    { w: 'Seguimos', t0: 2.0, t1: 2.5 }, { w: 'acá', t0: 2.5, t1: 2.8 },
    { w: 'después', t0: 5.0, t1: 5.5 }, { w: 'del', t0: 5.5, t1: 5.6 }, { w: 'corte', t0: 5.6, t1: 6.0 },
  ];
  const cues = cuesFromTranscript(words, 10, { maxChars: 42, maxRows: 2 });
  assert.deepEqual(cues.map(c => c.text), ['Hola a todos.', 'Seguimos acá', 'después del corte']);
  assert.equal(cues[0]!.t0, 1);
});

test('ass colours are &HAABBGGRR with inverted alpha', () => {
  assert.equal(assColor('#ffffff'), '&H00FFFFFF');
  assert.equal(assColor('#1d1f24d9'), '&H26241F1D');
  assert.equal(assColor('#102030'), '&H00302010');
});

test('ass file: sized to the video, styled from the theme, one event per cue', () => {
  const style = { family: 'Inter', size: 46, bold: true, color: '#ffffff', background: '#1d1f24d9', bottom: 0.06, maxWidth: 0.78, padding: 18 };
  const ass = buildAss([{ t0: 1.5, t1: 3.25, text: 'Hola {mundo}' }, { t0: 61, t1: 3725.5, text: 'Dos' }], style, { width: 1280, height: 720 });
  assert.match(ass, /PlayResX: 1280\r?\nPlayResY: 720/);
  // 720p is two thirds of the 1080p the theme is designed for
  assert.match(ass, /Style: Default,Inter,31,/);
  assert.match(ass, /Dialogue: 0,0:00:01\.50,0:00:03\.25,Default,,0,0,0,,Hola \(mundo\)/);
  assert.match(ass, /Dialogue: 0,0:01:01\.00,1:02:05\.50,/);
  assert.equal(ass.match(/^Dialogue:/gm)!.length, 2);
});

test('rows: a long cue is broken into even rows, a short one is left alone', () => {
  const long = 'Para levantar cada tambor de columna, los griegos usaban grúas de madera y poleas.';
  assert.deepEqual(wrapRows('Todo empezaba en la cantera.', 42), ['Todo empezaba en la cantera.']);
  const rows = wrapRows(long, 42);
  assert.equal(rows.length, 2);
  for (const r of rows) assert.ok(r.length <= 42, r);
  assert.ok(Math.abs(rows[0]!.length - rows[1]!.length) <= 12, rows.join(' | '));
  assert.equal(rows.join(' '), long);
  const ass = buildAss([{ t0: 0, t1: 2, text: long }], { family: 'Inter', size: 46, bold: false, color: '#ffffff', bottom: 0.06, maxWidth: 0.78, padding: 18 }, { width: 1920, height: 1080 });
  assert.ok(ass.includes(rows.join('\\N')), ass);
});

test('srt: written and read back', () => {
  const cues = [{ t0: 1.5, t1: 3.25, text: 'Hola' }, { t0: 3661.001, t1: 3662, text: 'Dos líneas\nde texto' }];
  const srt = buildSrt(cues);
  assert.match(srt, /^1\n00:00:01,500 --> 00:00:03,250\nHola\n\n2\n01:01:01,001 --> 01:01:02,000\n/);
  assert.deepEqual(parseSrt(srt), cues);
  assert.deepEqual(parseSrt('\uFEFF1\r\n00:00:01,500 --> 00:00:03,250\r\nHola\r\n'), [cues[0]]);
});

test('mix plan, narrate: voice lines at their times, music under them for the whole clip, original removed', () => {
  const clip = { ...base, mode: 'narrate', music: { file: 'm.mp3', level: -18 } } as Clip;
  const placed = placeNarration([spoken('a', 4, ['uno']), spoken('b', 4, ['dos'])], 20).lines;
  const m = buildClipMix(clip, 20, placed, cfg.audio);
  assert.deepEqual(m.tracks.filter(t => t.bus === 'narration').map(t => [t.source, t.at]), placed.map(l => [`nar:${l.id}`, l.t0]));
  const music = m.tracks.find(t => t.bus === 'music')!;
  assert.equal(music.until, 20);
  assert.equal(m.buses.music.levelDb, -18);
  assert.equal(m.ducking.enabled, true);
  assert.equal(m.tracks.some(t => t.source === 'original'), false);
  assert.equal(m.buses.bed, undefined);
  assert.equal(m.dur, 20);
});

test('mix plan, narrate keeping the original: it becomes a quiet bed', () => {
  const clip = { ...base, mode: 'narrate', original: { keep: true } } as Clip;
  const m = buildClipMix(clip, 20, placeNarration([spoken('a', 4, ['uno'])], 20).lines, cfg.audio);
  assert.deepEqual(m.tracks.filter(t => t.source === 'original').map(t => t.bus), ['bed']);
  assert.equal(m.buses.bed!.levelDb, -20);
  assert.equal(m.ducking.enabled, false, 'no music, nothing to duck');
});

test('mix plan, transcribe: the original is the speech and music ducks under it', () => {
  const clip = { ...base, mode: 'transcribe', music: { file: 'm.mp3', duck: -12 } } as Clip;
  const m = buildClipMix(clip, 33.3, [], cfg.audio);
  assert.deepEqual(m.tracks.filter(t => t.bus === 'narration').map(t => [t.source, t.at]), [['original', 0]]);
  assert.equal(m.ducking.amountDb, -12);
  assert.equal(m.buses.music.levelDb, cfg.audio.musicLevelDb);
});

test('final command: burns the subtitles, replaces the audio, adds a selectable track, keeps the clip length', () => {
  const a = finalArgs({ video: 'C:/in/clip.mp4', audio: 'audio.m4a', ass: 'subs.ass', srt: 'subs.srt', fontsDir: 'fonts', duration: 12.5, language: 'es-ES', out: 'C:/out/x.mp4', burnIn: true });
  const s = a.join(' ');
  assert.match(s, /-vf subtitles=subs\.ass:fontsdir=fonts/);
  assert.match(s, /-map 0:v:0 -map 1:a:0 -map 2:s:0/);
  assert.match(s, /-c:s mov_text -metadata:s:s:0 language=spa/);
  assert.match(s, /-c:v libx264/);
  assert.match(s, /-t 12\.5/);
  assert.equal(a.at(-1), 'C:/out/x.mp4');
});

test('final command: without burn-in the picture is copied, not re-encoded', () => {
  const a = finalArgs({ video: 'in.mp4', audio: 'audio.m4a', ass: 'subs.ass', srt: 'subs.srt', fontsDir: 'fonts', duration: 5, language: 'en-US', out: 'o.mp4', burnIn: false }).join(' ');
  assert.doesNotMatch(a, /subtitles=/);
  assert.match(a, /-c:v copy/);
  assert.match(a, /language=eng/);
});
