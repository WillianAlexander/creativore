// U4: planAudio computes the audio stage identity without generating music or effects, mixing or mastering.
// Visual-only scene edits keep it; music, mix and event/time changes change it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { planAudio } from '../src/audio/pipeline.js';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { runVoice } from '../src/voice/pipeline.js';
import type { ProviderName, SynthRequest, VoiceProvider } from '../src/voice/providers.js';
import { ROOT } from './helpers.js';

function writeWav(file: string, seconds: number): void {
  const rate = 24000;
  const n = Math.round(seconds * rate);
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 20) * 8000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

class Fake implements VoiceProvider {
  constructor(readonly name: ProviderName) {}
  async model() { return 'fake@1'; }
  params() { return {}; }
  async synth(lines: SynthRequest[], out: string) {
    return lines.map(l => {
      const wav = path.join(out, `${l.id}.wav`);
      writeWav(wav, 1 + l.spoken.length / 30);
      return { id: l.id, wav, duration: 1 + l.spoken.length / 30, sampleRate: 24000 };
    });
  }
}

async function sandbox(): Promise<{ cfg: EngineConfig; dir: string; edit(f: (p: any, s: any) => void): void; done(): void }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-plan-'));
  const cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  cfg.paths.build = path.join(tmp, 'build');
  cfg.paths.cache = path.join(tmp, 'build', '.cache');
  const dir = path.join(tmp, 'demo-neutral');
  fs.cpSync(path.join(ROOT, 'projects', 'demo-neutral'), dir, { recursive: true });
  const v = await runVoice(cfg, dir, { providerFactory: n => new Fake(n), noAsr: true });
  assert.ok(v.timeline, JSON.stringify(v.issues));
  return {
    cfg, dir,
    edit(f) {
      const p = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
      const s = JSON.parse(fs.readFileSync(path.join(dir, 'scenes.json'), 'utf8'));
      f(p, s);
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(p));
      fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify(s));
    },
    done: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

test('planAudio: stable identity, no audio work, insensitive to visual-only edits, sensitive to music/mix/events', async () => {
  const s = await sandbox();
  try {
    const a = await planAudio(s.cfg, s.dir);
    assert.equal(a.ok, true, JSON.stringify(a.issues));
    assert.match(a.identity!, /^[0-9a-f]{64}$/);
    assert.equal((await planAudio(s.cfg, s.dir)).identity, a.identity, 'deterministic');
    // nothing generated: no music, effects, stems or masters
    assert.equal(fs.existsSync(path.join(s.cfg.paths.cache, 'audio')), false);
    assert.equal(fs.existsSync(path.join(s.cfg.paths.build, 'demo-neutral', 'audio')), false);
    // the descriptor covers narration, music, effects, events/times, mix and mastering, engine version
    const d = a.descriptor!;
    assert.ok(d.narration.length === 8 && d.narration.every(n => /^[0-9a-f]{64}$/.test(n.sha256)));
    assert.equal(d.music.kind, 'preset');
    assert.deepEqual(d.sfx, ['soft-pop', 'soft-tick', 'soft-whoosh']);
    assert.ok(d.timeline.tracks.some(t => t.bus === 'sfx'));
    assert.ok(d.audioEngine >= 1);

    // visual-only: a title text and a camera move do not change events or times
    s.edit((_p, sc) => { sc.scenes[0].params.title = 'Otro título'; sc.scenes[0].camera = { move: 'static' }; });
    assert.equal((await planAudio(s.cfg, s.dir)).identity, a.identity, 'visual-only edit keeps the audio identity');

    // music only
    s.edit(p => { p.music = { preset: 'soft-pulse' }; });
    const m = await planAudio(s.cfg, s.dir);
    assert.notEqual(m.identity, a.identity, 'music change → new identity');
    s.edit(p => { p.music = { preset: 'soft-pulse', level: -20 }; });
    const lvl = await planAudio(s.cfg, s.dir);
    assert.notEqual(lvl.identity, m.identity, 'music level → new identity');

    // events: move the bullets' second cue to another line
    s.edit(p => { delete p.music; });
    assert.equal((await planAudio(s.cfg, s.dir)).identity, a.identity, 'back to the original');
    s.edit((_p, sc) => { sc.scenes[1].cues[0].at = 'm3'; sc.scenes[1].cues[1].at = 'm3+0.5'; });
    assert.notEqual((await planAudio(s.cfg, s.dir)).identity, a.identity, 'moved cue → effects move → new identity');

    // mastering target
    s.edit((p, sc) => { sc.scenes[1].cues[0].at = 'm2'; sc.scenes[1].cues[1].at = 'm3'; p.output.loudness = -16; });
    assert.notEqual((await planAudio(s.cfg, s.dir)).identity, a.identity, 'mastering target → new identity');
  } finally {
    s.done();
  }
});
