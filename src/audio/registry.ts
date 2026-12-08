// Audio Registry: every file the mix uses, with kind, origin, sha256 and format. External audio (recordings, music
// assets) is converted once to 48 kHz stereo PCM 24-bit WAV, cached by the source's sha256 and conversion settings.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { sha256File } from '../contracts/assets.js';
import { runProcess } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';
import { readWavInfo } from '../voice/wav.js';

export type AudioKind = 'narration' | 'music' | 'sfx';

export interface AudioEntry {
  id: string;
  kind: AudioKind;
  file: string;
  sha256: string;
  duration: number;
  sampleRate: number;
  channels: number;
  /** Where it came from: voice line, music preset, sfx recipe, project asset. */
  origin: string;
}

export class AudioRegistry {
  readonly entries = new Map<string, AudioEntry>();

  async addWav(id: string, kind: AudioKind, file: string, origin: string): Promise<AudioEntry> {
    if (!fs.existsSync(file)) throw new EngineError('USAGE', `audio file missing for ${id}: ${file}`);
    const info = readWavInfo(file);
    const e: AudioEntry = { id, kind, file, sha256: await sha256File(file), duration: Math.round(info.duration * 1e6) / 1e6, sampleRate: info.sampleRate, channels: info.channels, origin };
    this.entries.set(id, e);
    return e;
  }

  /** Converts any audio ffmpeg reads to 48 kHz stereo PCM 24-bit WAV under cacheDir, then registers it. */
  async addExternal(cfg: EngineConfig, id: string, kind: AudioKind, source: string, cacheDir: string, origin: string): Promise<AudioEntry> {
    const srcSha = await sha256File(source);
    const key = createHash('sha256').update(JSON.stringify({ v: 1, srcSha, sr: 48000, ch: 2, fmt: 'pcm_s24le' })).digest('hex');
    const out = path.join(cacheDir, `${key}.wav`);
    if (!fs.existsSync(out)) {
      fs.mkdirSync(cacheDir, { recursive: true });
      const tmp = `${out}.part.wav`;
      const r = await runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', '-i', source, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s24le', '-fflags', '+bitexact', '-flags:a', '+bitexact', tmp], { timeoutMs: 10 * 60_000 });
      if (!r.ok) throw new EngineError('PROCESS_FAILED', `ffmpeg could not convert ${source}: ${r.spawnError?.message ?? r.stderr.trim()}`);
      fs.renameSync(tmp, out);
    }
    return this.addWav(id, kind, out, `${origin} (sha256 ${srcSha.slice(0, 12)})`);
  }

  get(id: string): AudioEntry {
    const e = this.entries.get(id);
    if (!e) throw new EngineError('USAGE', `audio source "${id}" is not registered`);
    return e;
  }

  list(): AudioEntry[] {
    return [...this.entries.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
}
