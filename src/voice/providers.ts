// Voice providers. Each turns narration lines into one WAV per line in an output folder. Kokoro and Edge reuse
// Lemo-Opuscar's scripts (core/tts/tts.py, tts_zh.py) run with the engine's per-OS Python; "file" converts recordings
// the project ships. Templates never see providers: they only get times from the timeline.
import { createHash } from 'node:crypto';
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
  /** Trim leading/trailing silence of a recording (provider "file"). */
  trim?: boolean;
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
  /** Model/engine identity with a version or content hash, recorded per line and part of the cache key. */
  model(): Promise<string>;
  /** The exact parameters this provider passes for a line (recorded and part of the cache key). */
  params(l: SynthRequest): Record<string, unknown>;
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
  abstract model(): Promise<string>;

  params(l: SynthRequest): Record<string, unknown> {
    const { id: _id, text: _text, ...rest } = this.lineJson(l);
    return rest;
  }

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

/** sha256 of a large file, remembered by path + size + mtime so the 300 MB model is hashed once. */
function fileHashMemo(file: string, memoDir: string): string {
  const st = fs.statSync(file);
  const memo = path.join(memoDir, 'model-hashes.json');
  let known: Record<string, string> = {};
  try {
    known = JSON.parse(fs.readFileSync(memo, 'utf8')) as Record<string, string>;
  } catch {
    known = {};
  }
  const k = `${path.resolve(file)}|${st.size}|${Math.round(st.mtimeMs)}`;
  if (!known[k]) {
    const h = createHash('sha256');
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(8 << 20);
      let n: number;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
    known[k] = h.digest('hex');
    fs.mkdirSync(memoDir, { recursive: true });
    fs.writeFileSync(memo, JSON.stringify(known, null, 1));
  }
  return known[k]!;
}

/** Kokoro (offline, ONNX). Speed defaults to Lemo's 0.92; the model is identified by the hashes of its two files. */
export class KokoroProvider extends LemoScriptProvider {
  readonly name = 'kokoro' as const;
  protected readonly script = 'tts.py';
  protected lineJson(l: SynthRequest): Record<string, unknown> {
    return { id: l.id, text: l.spoken, voice: l.voice, speed: Math.round((l.speed ?? 1) * 0.92 * 10000) / 10000, ...(l.lang ? { lang: l.lang } : {}) };
  }
  async model(): Promise<string> {
    const dir = path.join(this.cfg.lemo.path, 'core', 'tts');
    const onnx = path.join(dir, 'kokoro-v1.0.onnx');
    const voices = path.join(dir, 'voices-v1.0.bin');
    if (!fs.existsSync(onnx) || !fs.existsSync(voices)) throw new VoiceError('kokoro', 'unavailable', `Kokoro model files missing in ${dir}`);
    const memo = path.join(this.cfg.paths.cache, 'voice');
    return `kokoro-v1.0@onnx:${fileHashMemo(onnx, memo).slice(0, 16)}+voices:${fileHashMemo(voices, memo).slice(0, 16)}`;
  }
}

/** Microsoft Edge neural voices (online). Speed maps to a rate percentage. */
export class EdgeProvider extends LemoScriptProvider {
  readonly name = 'edge' as const;
  protected readonly script = 'tts_zh.py';
  protected lineJson(l: SynthRequest): Record<string, unknown> {
    const pct = Math.round(((l.speed ?? 1) - 1) * 100);
    return { id: l.id, text: l.spoken, voice: l.voice, rate: `${pct >= 0 ? '+' : ''}${pct}%`, pitch: '+0Hz' };
  }
  private version: string | null = null;
  /** edge-tts client version (the voices themselves are Microsoft's online service and are not versioned). */
  async model(): Promise<string> {
    if (this.version === null) {
      const r = await runProcess(lemoPython(this.cfg), ['-c', 'import importlib.metadata as m; print(m.version("edge-tts"))'], { env: pythonEnv(this.cfg), timeoutMs: 60_000 });
      if (!r.ok) throw new VoiceError('edge', 'unavailable', `edge-tts is not installed in ${lemoPython(this.cfg)}`);
      this.version = r.stdout.trim();
    }
    return `edge-tts@${this.version}`;
  }
}

/** Leading/trailing silence trim for human recordings: −45 dBFS, keeping short natural pauses at the edges. */
export const TRIM_FILTER = 'silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.1,areverse';

/** Human recordings shipped as project assets (any format ffmpeg reads) → 24 kHz mono 16-bit WAV, edges trimmed. */
export class FileProvider implements VoiceProvider {
  readonly name = 'file' as const;
  constructor(private readonly cfg: EngineConfig) {}
  async model(): Promise<string> {
    return 'recording';
  }
  params(l: SynthRequest): Record<string, unknown> {
    return { sampleRate: 24000, channels: 1, trim: l.trim !== false, ...(l.trim !== false ? { trimFilter: TRIM_FILTER } : {}) };
  }
  async synth(lines: SynthRequest[], outDir: string): Promise<SynthOutput[]> {
    fs.mkdirSync(outDir, { recursive: true });
    for (const l of lines) {
      if (!l.source) throw new VoiceError('file', 'input', `line "${l.id}" has no recording`);
      const filter = l.trim !== false ? ['-af', TRIM_FILTER] : [];
      const r = await runProcess(this.cfg.tools.ffmpeg, ['-v', 'error', '-y', '-i', l.source, ...filter, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', path.join(outDir, `${l.id}.wav`)], { timeoutMs: 120_000 });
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
