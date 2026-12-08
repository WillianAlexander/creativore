// Audio Timeline: positions narration clips (from the voice timeline), the music bed and effects (from scene events
// mapped through the theme's foley table) and fixes the bus, ducking and mastering settings. Pure function.
import type { AudioDefaults } from '../config/config.js';
import type { Project, Timeline } from '../contracts/types.js';
import type { SoundEvent } from '../runtime/core.js';

export interface AudioTrack {
  id: string;
  bus: 'narration' | 'music' | 'sfx';
  source: string;
  at: number;
  gainDb: number;
  pan?: number;
  fadeIn?: number;
  fadeOut?: number;
  until?: number;
  event?: { type: string; t: number; scene?: string };
}

export interface AudioTimeline {
  contract: 'reel.audiotimeline/v1';
  project: string;
  sampleRate: 48000;
  dur: number;
  tracks: AudioTrack[];
  buses: {
    narration: { targetRmsDb: number; compress?: boolean };
    music: { levelDb: number };
    sfx: { levelDb: number; enabled: boolean };
  };
  ducking: { enabled: boolean; amountDb: number; attack: number; release: number };
  master: { targetLufs: number; truePeak: number; aacBitrate: string };
}

export interface MusicPlan {
  kind: 'preset' | 'asset' | 'none';
  preset?: string;
  asset?: string;
  bpm: number;
  key: string;
  seed: number;
}

export function musicPlan(p: Project, d: AudioDefaults): MusicPlan {
  const m = p.music;
  const bpm = m?.bpm ?? 84;
  const key = m?.key ?? 'A minor';
  const seed = m?.seed ?? 0;
  if (m?.asset) return { kind: 'asset', asset: m.asset, bpm, key, seed };
  const preset = m?.preset ?? d.defaultMusicPreset;
  return preset === 'none' ? { kind: 'none', bpm, key, seed } : { kind: 'preset', preset, bpm, key, seed };
}

/** Effect recipe for an event type, from the theme's foley map; null = no sound for that event. */
export type FoleyMap = Record<string, string>;

export interface UnmappedEvent {
  type: string;
  count: number;
}

export function buildAudioTimeline(
  p: Project,
  tl: Timeline,
  events: SoundEvent[],
  foley: FoleyMap,
  d: AudioDefaults,
): { timeline: AudioTimeline; unmapped: UnmappedEvent[]; sfxRecipes: string[] } {
  const tracks: AudioTrack[] = [];
  for (const l of tl.lines) {
    if (!l.audio) throw new Error(`timeline line "${l.id}" has no audio (run reel voice)`);
    tracks.push({ id: `nar-${l.id}`, bus: 'narration', source: `nar:${l.id}`, at: l.t0, gainDb: 0 });
  }
  const mp = musicPlan(p, d);
  if (mp.kind !== 'none') tracks.push({ id: 'music', bus: 'music', source: 'music', at: 0, gainDb: 0, fadeIn: 1.0, fadeOut: Math.min(2.5, tl.dur / 4), until: tl.dur });

  const sfxEnabled = p.audio?.sfx?.enabled ?? true;
  const unmapped = new Map<string, number>();
  const recipes = new Set<string>();
  if (sfxEnabled) {
    let n = 0;
    for (const e of events) {
      const recipe = foley[e.type];
      if (!recipe) {
        unmapped.set(e.type, (unmapped.get(e.type) ?? 0) + 1);
        continue;
      }
      recipes.add(recipe);
      // alternate a little stereo position so repeated ticks do not pile up in the centre
      const pan = e.type === 'tick' ? (n % 2 === 0 ? -0.15 : 0.15) : 0;
      tracks.push({ id: `sfx-${String(n).padStart(3, '0')}`, bus: 'sfx', source: `sfx:${recipe}`, at: Math.max(0, e.t), gainDb: 0, pan, event: { type: e.type, t: e.t, ...(typeof e.scene === 'string' ? { scene: e.scene } : {}) } });
      n++;
    }
  }
  const timeline: AudioTimeline = {
    contract: 'reel.audiotimeline/v1',
    project: p.id,
    sampleRate: 48000,
    dur: tl.dur,
    tracks,
    buses: {
      narration: { targetRmsDb: d.voiceRmsDb },
      music: { levelDb: p.music?.level ?? d.musicLevelDb },
      sfx: { levelDb: p.audio?.sfx?.level ?? d.sfxLevelDb, enabled: sfxEnabled },
    },
    ducking: {
      enabled: (p.audio?.ducking?.enabled ?? true) && mp.kind !== 'none',
      amountDb: p.music?.duck ?? d.ducking.amountDb,
      attack: p.audio?.ducking?.attack ?? d.ducking.attack,
      release: p.audio?.ducking?.release ?? d.ducking.release,
    },
    master: { targetLufs: p.output.loudness ?? d.targetLufs, truePeak: p.output.truePeak ?? d.truePeak, aacBitrate: d.aacBitrate },
  };
  return { timeline, unmapped: [...unmapped].map(([type, count]) => ({ type, count })), sfxRecipes: [...recipes].sort() };
}
