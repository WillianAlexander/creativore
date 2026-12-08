// Audio timeline and QC logic without running audio tools.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config/config.js';
import { schemaValidator } from '../src/contracts/registry.js';
import type { Project, Timeline } from '../src/contracts/types.js';
import { approxMeasure } from '../src/audio/events.js';
import { runQc, unexpectedSilences, type Analysis, type QcInput } from '../src/audio/qc.js';
import { buildAudioTimeline, musicPlan } from '../src/audio/timeline.js';
import { ROOT } from './helpers.js';

const cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
const project = (): Project => JSON.parse(fs.readFileSync(path.join(ROOT, 'projects', 'demo-neutral', 'project.json'), 'utf8'));

function voiceTimeline(p: Project): Timeline {
  let t = 1;
  const lines = p.narration.map(l => {
    const line = { id: l.id, section: l.section, t0: t, t1: t + 2, text: l.text, audio: { file: `current/${l.id}.wav`, sha256: 'a'.repeat(64), duration: 2 } };
    t += 3;
    return line;
  });
  return { contract: 'reel.timeline/v1', project: p.id, source: 'voice', dur: t + 1, sections: [], lines, subtitles: [] };
}

const events = [
  { t: 0, type: 'scene', scene: 'a' },
  { t: 0.1, type: 'whoosh', scene: 'a' },
  { t: 5, type: 'tick', scene: 'b' },
  { t: 6, type: 'tick', scene: 'b' },
  { t: 9, type: 'pop', scene: 'c' },
];
const foley = { whoosh: 'soft-whoosh', tick: 'soft-tick', pop: 'soft-pop' };

test('audio timeline: narration at line times, a music bed, one effect per mapped event, engine defaults', () => {
  const p = project();
  const tl = voiceTimeline(p);
  const { timeline, unmapped, sfxRecipes } = buildAudioTimeline(p, tl, events, foley, cfg.audio);
  assert.equal(schemaValidator('audiotimeline', 1)(timeline), true);
  const nar = timeline.tracks.filter(t => t.bus === 'narration');
  assert.deepEqual(nar.map(t => [t.source, t.at]), tl.lines.map(l => [`nar:${l.id}`, l.t0]));
  const music = timeline.tracks.filter(t => t.bus === 'music');
  assert.equal(music.length, 1);
  assert.equal(music[0]!.until, tl.dur);
  const fx = timeline.tracks.filter(t => t.bus === 'sfx');
  assert.deepEqual(fx.map(t => [t.source, t.at]), [['sfx:soft-whoosh', 0.1], ['sfx:soft-tick', 5], ['sfx:soft-tick', 6], ['sfx:soft-pop', 9]]);
  assert.deepEqual(unmapped, [{ type: 'scene', count: 1 }]);
  assert.deepEqual(sfxRecipes, ['soft-pop', 'soft-tick', 'soft-whoosh']);
  assert.deepEqual(timeline.master, { targetLufs: -14, truePeak: -1, aacBitrate: '192k' });
  assert.deepEqual(timeline.ducking, { enabled: true, amountDb: -9, attack: 0.08, release: 0.6 });
  assert.equal(timeline.sampleRate, 48000);
});

test('project settings override the defaults: loudness, true peak, music level/duck, effects, ducking', () => {
  const p = project();
  p.output.loudness = -16;
  p.output.truePeak = -2;
  p.music = { preset: 'soft-pulse', level: -20, duck: -12, bpm: 100, key: 'C major', seed: 3 };
  p.audio = { sfx: { enabled: false }, ducking: { attack: 0.2, release: 1 } };
  const { timeline } = buildAudioTimeline(p, voiceTimeline(p), events, foley, cfg.audio);
  assert.deepEqual(timeline.master, { targetLufs: -16, truePeak: -2, aacBitrate: '192k' });
  assert.equal(timeline.buses.music.levelDb, -20);
  assert.deepEqual(timeline.ducking, { enabled: true, amountDb: -12, attack: 0.2, release: 1 });
  assert.equal(timeline.tracks.filter(t => t.bus === 'sfx').length, 0);
  assert.deepEqual(musicPlan(p, cfg.audio), { kind: 'preset', preset: 'soft-pulse', bpm: 100, key: 'C major', seed: 3 });
  p.music = { preset: 'none' };
  const none = buildAudioTimeline(p, voiceTimeline(p), events, foley, cfg.audio).timeline;
  assert.equal(none.tracks.some(t => t.bus === 'music'), false);
  assert.equal(none.ducking.enabled, false, 'nothing to duck without music');
  p.music = { preset: 'x', asset: 'bed' };
  assert.equal(musicPlan(p, cfg.audio).kind, 'asset');
});

test('a voice timeline without audio refuses to build', () => {
  const p = project();
  const tl = voiceTimeline(p);
  delete (tl.lines[0] as { audio?: unknown }).audio;
  assert.throws(() => buildAudioTimeline(p, tl, [], foley, cfg.audio), /no audio/);
});

// ---------- QC ----------

const clean: Analysis = { sampleRate: 48000, channels: 2, subtype: 'PCM_24', duration: 20, peakDb: -2, clippedRuns: 0, nonFinite: 0, dcOffset: 0, silences: [] };

function qcInput(over: Partial<QcInput> = {}): QcInput {
  const p = project();
  const { timeline } = buildAudioTimeline(p, voiceTimeline(p), events, foley, cfg.audio);
  timeline.dur = 20;
  return {
    timeline,
    sourceDurations: Object.fromEntries(timeline.tracks.map(t => [t.source, 2])),
    master: clean,
    masterLoudness: { integrated: -14.1, truePeak: -1.2, lra: 5 },
    aacLoudness: { integrated: -14.1, truePeak: -1.1, lra: 5 },
    aacDuration: 20.02,
    premix: clean,
    inputs: [],
    ducking: { enabled: true, targetDb: -9, measuredDb: -8.2 },
    events: { mapped: 4, placed: 4 },
    ...over,
  };
}

const status = (checks: ReturnType<typeof runQc>, id: string): string => checks.find(c => c.id === id)!.status;

test('QC passes a clean master', () => {
  const c = runQc(qcInput());
  assert.deepEqual(c.filter(x => x.status !== 'ok').map(x => x.id), []);
});

test('QC detects loudness off target, true-peak overs, clipping, NaN, format and duration errors', () => {
  assert.equal(status(runQc(qcInput({ masterLoudness: { integrated: -14.8, truePeak: -1.2, lra: 5 } })), 'loudness'), 'warn');
  assert.equal(status(runQc(qcInput({ masterLoudness: { integrated: -16, truePeak: -1.2, lra: 5 } })), 'loudness'), 'fail');
  assert.equal(status(runQc(qcInput({ aacLoudness: { integrated: -14, truePeak: -0.6, lra: 5 } })), 'true-peak-aac'), 'fail');
  assert.equal(status(runQc(qcInput({ master: { ...clean, clippedRuns: 3 } })), 'clipping'), 'fail');
  assert.equal(status(runQc(qcInput({ inputs: [{ id: 'nar:x', analysis: { ...clean, clippedRuns: 2 } }] })), 'input-clipping'), 'warn');
  assert.equal(status(runQc(qcInput({ premix: { ...clean, nonFinite: 5 } })), 'non-finite'), 'fail');
  assert.equal(status(runQc(qcInput({ master: { ...clean, sampleRate: 44100 } })), 'format'), 'fail');
  assert.equal(status(runQc(qcInput({ master: { ...clean, duration: 19.5 } })), 'duration'), 'fail');
  assert.equal(status(runQc(qcInput({ ducking: { enabled: true, targetDb: -9, measuredDb: -1 } })), 'ducking'), 'warn');
  assert.equal(status(runQc(qcInput({ events: { mapped: 4, placed: 3 } })), 'sfx-sync'), 'fail');
});

test('QC flags silence only where something should sound', () => {
  // music runs 0–20 s: any long silence inside is a dropout
  assert.equal(status(runQc(qcInput({ master: { ...clean, silences: [[8, 11]] } })), 'silence'), 'fail');
  // fade-in / tail are allowed to be quiet
  assert.equal(status(runQc(qcInput({ master: { ...clean, silences: [[0, 1.2], [19.2, 20]] } })), 'silence'), 'ok');
  // without music, a gap between narration clips where nothing is scheduled is fine
  const sounding: Array<[number, number]> = [[1, 3], [4, 6]];
  assert.deepEqual(unexpectedSilences([[6.2, 9]], sounding, 20), []);
  assert.deepEqual(unexpectedSilences([[1.5, 3]], sounding, 20), [[1.5, 3]]);
});

test('layout-only text measure used for event extraction is deterministic', () => {
  assert.equal(approxMeasure('700 64px "Inter"', 'abcd'), 4 * 64 * 0.55);
  assert.equal(approxMeasure('nonsense', 'ab'), 2 * 16 * 0.55);
});
