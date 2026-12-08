// Voice providers. Each turns narration lines into one WAV per line in an output folder. Kokoro and Edge reuse
// Lemo-Opuscar's scripts (core/tts/tts.py, tts_zh.py) run with the engine's per-OS Python; "file" converts recordings
// the project ships. Templates never see providers: they only get times from the timeline.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { runProcess, type RunResult } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';
import { readWavInfo } from './wav.js';

export type ProviderName = 'kokoro' | 'edge' | 'file';

export interface SynthRequest {
  id: string;
  /** Text the voice says (project "say" or "text"). */
  spoken: string;
  voice: string;
  speed?: number;
  /** Provider language code (Kokoro: es, en-us…). */
  lang?: string;
  /** Absolute path of a recording (provider "file"). */
  source?: string;
}

export interface SynthOutput {
  id: string;
  wav: string;
  duration: number;
  sampleRate: number;
}

export class VoiceError extends Error {
  constructor(readonly provider: ProviderName, readonly kind: 'network' | 'input' | 'unavailable' | 'failed', message: string) {
    super(message);
    this.name = 'VoiceError';
  }
}

export interface VoiceProvider {
  readonly name: ProviderName;
  synth(lines: SynthRequest[], outDir: string): Promise<SynthOutput[]>;
}

/** Python that runs Lemo's audio scripts: lemo.python from engine.local.json / REEL_LEMO_PYTHON. */
export function lemoPython(cfg: EngineConfig): string {
  if (cfg.lemo.python === 'auto') {
    throw new EngineError('CONFIG_INVALID', 'lemo.python is "auto": set the per-OS venv in engine.local.json (e.g. .venv-lemo-win/Scripts/python.exe) or REEL_LEMO_PYTHON');
  }
  return cfg.lemo.python;
}

/** Environment for Lemo's Python scripts: UTF-8 I/O (Windows consoles default to cp1252) and the configured ffmpeg first on PATH. */
export function pythonEnv(cfg: EngineConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', HF_HUB_DISABLE_SYMLINKS_WARNING: '1' };
  if (path.isAbsolute(cfg.tools.ffmpeg)) {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = `${path.dirname(cfg.tools.ffmpeg)}${path.delimiter}${env[key] ?? ''}`;
  }
  return env;
}

function tail(r: RunResult): string {
  return (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-6).join('\n');
}

function collect(lines: SynthRequest[], outDir: string, provider: ProviderName): SynthOutput[] {
  return lines.map(l => {
    const wav = path.join(outDir, `${l.id}.wav`);
    if (!fs.existsSync(wav)) throw new VoiceError(provider, 'failed', `no audio produced for line "${l.id}"`);
    const info = readWavInfo(wav);
    if (!(info.duration > 0.05)) throw new VoiceError(provider, 'failed', `audio for line "${l.id}" is empty`);
    return { id: l.id, wav, duration: Math.round(info.duration * 1000) / 1000, sampleRate: info.sampleRate };
  });
}

abstract class LemoScriptProvider implements VoiceProvider {
  abstract readonly name: ProviderName;
  protected abstract readonly script: string;
  constructor(protected readonly cfg: EngineConfig, protected readonly timeoutMs = 30 * 60_000) {}

  protected abstract lineJson(l: SynthRequest): Record<string, unknown>;

  async synth(lines: SynthRequest[], outDir: string): Promise<SynthOutput[]> {
    if (lines.length === 0) return [];
    fs.mkdirSync(outDir, { recursive: true });
    const input = path.join(outDir, 'lines.json');
    fs.writeFileSync(input, JSON.stringify(lines.map(l => this.lineJson(l)), null, 1));
    const script = path.join(this.cfg.lemo.path, 'core', 'tts', this.script);
    const r = await runProcess(lemoPython(this.cfg), [script, input, outDir], { cwd: this.cfg.lemo.path, env: pythonEnv(this.cfg), timeoutMs: this.timeoutMs });
    if (r.spawnError) throw new VoiceError(this.name, 'unavailable', `cannot start ${this.script}: ${r.spawnError.message}`);
    if (r.timedOut) throw new VoiceError(this.name, 'failed', `${this.script} timed out`);
    if (r.exitCode === 2 && this.name === 'edge') throw new VoiceError(this.name, 'network', `edge-tts could not reach Microsoft's service\n${tail(r)}`);
    if (r.exitCode !== 0) throw new VoiceError(this.name, /unknown voice|lang/i.test(r.stderr) ? 'input' : 'failed', `${this.script} exit ${r.exitCode}\n${tail(r)}`);
    return collect(lines, outDir, this.name);
  }
}

/** Kokoro (offline, ONNX). Speed defaults to Lemo's 0.92. */
export class KokoroProvider extends LemoScriptProvider {
  readonly name = 'kokoro' as const;
  protected readonly script = 'tts.py';
  protected lineJson(l: SynthRequest): Record<string, unknown> {
    return { id: l.id, text: l.spoken, voice: l.voice, ...(l.speed ? { speed: l.speed * 0.92 } : {}), ...(l.lang ? { lang: l.lang } : {}) };
  }
}

/** Microsoft Edge neural voices (online). Speed maps to a rate percentage. */
export class EdgeProvider extends LemoScriptProvider {
  readonly name = 'edge' as const;
  protected readonly script = 'tts_zh.py';
  protected lineJson(l: SynthRequest): Record<string, unknown> {
    const rate = l.speed ? `${Math.round((l.speed - 1) * 100) >= 0 ? '+' : ''}${Math.round((l.speed - 1) * 100)}%` : '+0%';
    return { id: l.id, text: l.spoken, voice: l.voice, rate };
  }
}

/** Recordings shipped as project assets, converted to 24 kHz mono WAV with ffmpeg. */
export class FileProvider implements VoiceProvider {
  readonly name = 'file' as const;
  constructor(private readonly cfg: EngineConfig) {}
  async synth(lines: SynthRequest[], outDir: string): Promise<SynthOutput[]> {
    fs.mkdirSync(outDir, { recursive: true });
    for (const l of lines) {
      if (!l.source) throw new VoiceError('file', 'input', `line "${l.id}" has no recording`);
      const r = await runProcess(this.cfg.tools.ffmpeg, ['-v', 'error', '-y', '-i', l.source, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', path.join(outDir, `${l.id}.wav`)], { timeoutMs: 120_000 });
      if (!r.ok) throw new VoiceError('file', r.spawnError ? 'unavailable' : 'failed', `ffmpeg could not convert ${l.source}: ${r.spawnError?.message ?? tail(r)}`);
    }
    return collect(lines, outDir, 'file');
  }
}

export function makeProvider(name: ProviderName, cfg: EngineConfig): VoiceProvider {
  switch (name) {
    case 'kokoro': return new KokoroProvider(cfg);
    case 'edge': return new EdgeProvider(cfg);
    case 'file': return new FileProvider(cfg);
  }
}

/** Provider-specific language code from a BCP 47 tag (Kokoro wants "es", "en-us", "en-gb"…). */
export function providerLang(provider: ProviderName, language: string, override?: string): string | undefined {
  if (override) return override;
  if (provider !== 'kokoro') return undefined;
  const l = language.toLowerCase();
  if (l.startsWith('en-gb')) return 'en-gb';
  if (l.startsWith('en')) return 'en-us';
  return l.split('-')[0];
}
