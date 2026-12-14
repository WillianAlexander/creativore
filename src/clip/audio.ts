// Sound of a clip: the mix plan (pure) and its execution with the engine's mixer and mastering.
// narrate    → new voice lines on the narration bus; the original sound removed or kept as a quiet bed.
// transcribe → the original sound is the speech (narration bus).
// Music, when given, loops for the whole clip and ducks under whatever is on the narration bus.
import fs from 'node:fs';
import path from 'node:path';
import type { AudioDefaults, EngineConfig } from '../config/config.js';
import { master, type MasterResult } from '../audio/master.js';
import { AudioRegistry } from '../audio/registry.js';
import { runAudioJob } from '../audio/worker.js';
import type { Clip } from './contract.js';
import type { PlacedLine } from './place.js';

export interface ClipTrack {
  id: string;
  bus: 'narration' | 'music' | 'bed';
  source: string;
  at: number;
  gainDb: number;
  fadeIn?: number;
  fadeOut?: number;
  until?: number;
}

export interface ClipMix {
  dur: number;
  tracks: ClipTrack[];
  buses: {
    narration: { targetRmsDb: number };
    music: { levelDb: number };
    sfx: { levelDb: number; enabled: false };
    /** The video's own sound under a new narration, levelled relative to the voice. */
    bed?: { levelDb: number };
  };
  ducking: { enabled: boolean; amountDb: number; attack: number; release: number };
  master: { targetLufs: number; truePeak: number; aacBitrate: string };
}

export const BED_LEVEL_DB = -20;

export function buildClipMix(clip: Clip, dur: number, lines: PlacedLine[], d: AudioDefaults): ClipMix {
  const tracks: ClipTrack[] = [];
  const bed = clip.mode === 'narrate' && clip.original?.keep === true;
  if (clip.mode === 'transcribe') tracks.push({ id: 'original', bus: 'narration', source: 'original', at: 0, gainDb: 0, until: dur });
  else for (const l of lines) tracks.push({ id: `nar-${l.id}`, bus: 'narration', source: `nar:${l.id}`, at: l.t0, gainDb: 0 });
  if (bed) tracks.push({ id: 'original', bus: 'bed', source: 'original', at: 0, gainDb: 0, until: dur });
  if (clip.music) tracks.push({ id: 'music', bus: 'music', source: 'music', at: 0, gainDb: 0, fadeIn: 1.0, fadeOut: Math.min(2.5, dur / 4), until: dur });
  return {
    dur,
    tracks,
    buses: {
      narration: { targetRmsDb: d.voiceRmsDb },
      music: { levelDb: clip.music?.level ?? d.musicLevelDb },
      sfx: { levelDb: d.sfxLevelDb, enabled: false },
      ...(bed ? { bed: { levelDb: clip.original?.level ?? BED_LEVEL_DB } } : {}),
    },
    ducking: { enabled: clip.music !== undefined, amountDb: clip.music?.duck ?? d.ducking.amountDb, attack: d.ducking.attack, release: d.ducking.release },
    master: { targetLufs: d.targetLufs, truePeak: d.truePeak, aacBitrate: d.aacBitrate },
  };
}

export interface ClipAudioResult {
  aac: string;
  master: string;
  mix: ClipMix;
  report: Record<string, unknown>;
  mastering: MasterResult;
}

export interface ClipAudioInput {
  clipDir: string;
  clip: Clip;
  dur: number;
  lines: PlacedLine[];
  /** The clip's own sound as a WAV the registry already converted; null when the video is silent. */
  original: string | null;
  outDir: string;
}

export function needsOriginal(clip: Clip): boolean {
  return clip.mode === 'transcribe' || clip.original?.keep === true;
}

/** 48 kHz stereo WAV of any media file's sound, cached by the file's hash. */
export async function extractAudio(cfg: EngineConfig, media: string): Promise<string> {
  const reg = new AudioRegistry();
  return (await reg.addExternal(cfg, 'original', 'narration', media, path.join(cfg.paths.cache, 'audio', 'external'), 'clip sound')).file;
}

export async function runClipAudio(cfg: EngineConfig, input: ClipAudioInput): Promise<ClipAudioResult> {
  const { clip, clipDir, outDir } = input;
  const mix = buildClipMix(clip, input.dur, input.lines, cfg.audio);
  const reg = new AudioRegistry();
  const external = path.join(cfg.paths.cache, 'audio', 'external');
  for (const l of input.lines) await reg.addWav(`nar:${l.id}`, 'narration', l.file, `voice line ${l.id}`);
  if (mix.tracks.some(t => t.source === 'original')) await reg.addWav('original', clip.mode === 'transcribe' ? 'narration' : 'sfx', input.original!, 'clip sound');
  if (clip.music) await reg.addExternal(cfg, 'music', 'music', path.join(clipDir, clip.music.file), external, `clip music ${clip.music.file}`);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'stems'), { recursive: true });
  const stems: Record<string, string> = { narration: path.join(outDir, 'stems', 'narration.wav'), music: path.join(outDir, 'stems', 'music.wav'), sfx: path.join(outDir, 'stems', 'sfx.wav') };
  if (mix.buses.bed) stems.bed = path.join(outDir, 'stems', 'bed.wav');
  const premix = path.join(outDir, 'premix.wav');
  const report = await runAudioJob<Record<string, unknown>>(cfg, {
    op: 'mix', dur: mix.dur, tracks: mix.tracks, buses: mix.buses, ducking: mix.ducking,
    sources: Object.fromEntries(reg.list().map(e => [e.id, e.file])),
    out: { stems, premix },
  });
  const masterFile = path.join(outDir, 'master.wav');
  const aac = path.join(outDir, `${clip.id}.m4a`);
  const mastering = await master(cfg, premix, masterFile, aac, { lufs: mix.master.targetLufs, truePeak: mix.master.truePeak, aacBitrate: mix.master.aacBitrate });
  fs.writeFileSync(path.join(outDir, 'mix.json'), JSON.stringify(mix, null, 2) + '\n');
  return { aac, master: masterFile, mix, report, mastering };
}
