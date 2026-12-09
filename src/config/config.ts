// Engine configuration: engine.config.json (committed defaults) ← engine.local.json (machine overrides) ← REEL_* env vars.
import fs from 'node:fs';
import path from 'node:path';
import { EngineError } from '../shared/errors.js';

export interface EngineConfig {
  version: number;
  /** Folder that holds engine.config.json; relative paths resolve against it. */
  root: string;
  lemo: { path: string; expectedCommit: string | null; python: string };
  tools: { node: string; ffmpeg: string; ffprobe: string; python: string };
  requirements: { node: string; ffmpeg: string; python: string };
  paths: { projects: string; templates: string; themes: string; build: string; out: string; cache: string };
  render: { renderer: string; workers: number | 'auto'; fps: number; size: string; preferCanvas2d: boolean; frameEvery?: number; posterAt?: number };
  /** Delivery profile overrides for the MP4 muxer (video: encode|copy, crf, preset…); technical, not creative. */
  output: Record<string, unknown>;
  voice: {
    defaultProvider: 'kokoro' | 'edge';
    fallbackProvider: 'kokoro' | 'edge' | null;
    whisperModel: string;
    /** Default voice per provider and language prefix ("es", "en"…), used when a project names no voice for that provider. */
    defaultVoices: Record<string, Record<string, string>>;
  };
  process: { defaultTimeoutMs: number; maxOutputBytes: number };
  audio: AudioDefaults;
  /** Files that contributed to this config, in merge order. */
  sources: string[];
}

export interface AudioDefaults {
  sampleRate: 48000;
  targetLufs: number;
  truePeak: number;
  aacBitrate: string;
  /** Narration bus level (RMS of speech), dBFS. */
  voiceRmsDb: number;
  /** Music bed level relative to the narration, dB. */
  musicLevelDb: number;
  /** Effects level relative to the narration, dB. */
  sfxLevelDb: number;
  ducking: { amountDb: number; attack: number; release: number };
  defaultMusicPreset: string;
}

const AUDIO_DEFAULTS: AudioDefaults = {
  sampleRate: 48000, targetLufs: -14, truePeak: -1, aacBitrate: '192k', voiceRmsDb: -20, musicLevelDb: -14, sfxLevelDb: -16,
  ducking: { amountDb: -9, attack: 0.08, release: 0.6 }, defaultMusicPreset: 'ambient-pad',
};

type Json = Record<string, unknown>;

const ENV_OVERRIDES: Array<[string, string[]]> = [
  ['REEL_LIB', ['lemo', 'path']],
  ['REEL_LEMO_PYTHON', ['lemo', 'python']],
  ['REEL_FFMPEG', ['tools', 'ffmpeg']],
  ['REEL_FFPROBE', ['tools', 'ffprobe']],
  ['REEL_PYTHON', ['tools', 'python']],
  ['REEL_NODE', ['tools', 'node']],
];

function isObject(x: unknown): x is Json {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function deepMerge(base: Json, over: Json): Json {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k.startsWith('$')) continue;
    out[k] = isObject(v) && isObject(out[k]) ? deepMerge(out[k] as Json, v) : v;
  }
  return out;
}

function readJson(file: string): Json {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new EngineError('CONFIG_NOT_FOUND', `cannot read ${file}: ${(e as Error).message}`);
  }
  try {
    const v: unknown = JSON.parse(text);
    if (!isObject(v)) throw new Error('top level must be an object');
    return v;
  } catch (e) {
    throw new EngineError('CONFIG_INVALID', `${file} is not valid JSON: ${(e as Error).message}`);
  }
}

function get(obj: Json, keys: string[]): unknown {
  let cur: unknown = obj;
  for (const k of keys) cur = isObject(cur) ? cur[k] : undefined;
  return cur;
}

function set(obj: Json, keys: string[], value: unknown): void {
  let cur = obj;
  for (const k of keys.slice(0, -1)) {
    if (!isObject(cur[k])) cur[k] = {};
    cur = cur[k] as Json;
  }
  cur[keys[keys.length - 1]!] = value;
}

function req<T>(obj: Json, keys: string[], type: 'string' | 'number' | 'boolean', file: string): T {
  const v = get(obj, keys);
  if (typeof v !== type) throw new EngineError('CONFIG_INVALID', `${file}: "${keys.join('.')}" must be a ${type}`);
  return v as T;
}

/** Finds engine.config.json: explicit path, REEL_CONFIG, or walking up from `start`. */
export function findConfigFile(start: string, explicit?: string): string {
  const fromEnv = explicit ?? process.env.REEL_CONFIG;
  if (fromEnv) return path.resolve(fromEnv);
  let dir = path.resolve(start);
  for (;;) {
    const f = path.join(dir, 'engine.config.json');
    if (fs.existsSync(f)) return f;
    const up = path.dirname(dir);
    if (up === dir) throw new EngineError('CONFIG_NOT_FOUND', `engine.config.json not found from ${start} upwards`, 'run reel from the reel-engine folder or set REEL_CONFIG');
    dir = up;
  }
}

export function loadConfig(configFile: string, env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const root = path.dirname(configFile);
  let merged = readJson(configFile);
  const sources = [configFile];
  const local = path.join(root, 'engine.local.json');
  if (fs.existsSync(local)) {
    // One working copy can be shared by Windows and WSL: keys "win32", "linux", "darwin" hold per-OS overrides.
    const all = readJson(local);
    const perOs = all[process.platform];
    const { win32: _w, linux: _l, darwin: _d, ...common } = all;
    merged = deepMerge(merged, common);
    if (isObject(perOs)) merged = deepMerge(merged, perOs);
    sources.push(isObject(perOs) ? `${local}#${process.platform}` : local);
  }
  for (const [name, keys] of ENV_OVERRIDES) {
    const v = env[name];
    if (v) {
      set(merged, keys, v);
      sources.push(`env:${name}`);
    }
  }
  const f = sources.join(' + ');
  const workers = get(merged, ['render', 'workers']);
  if (workers !== 'auto' && !(Number.isInteger(workers) && (workers as number) > 0)) {
    throw new EngineError('CONFIG_INVALID', `${f}: "render.workers" must be "auto" or a positive integer`);
  }
  const provider = (k: string): 'kokoro' | 'edge' => {
    const v = get(merged, ['voice', k]);
    if (v !== 'kokoro' && v !== 'edge') throw new EngineError('CONFIG_INVALID', `${f}: "voice.${k}" must be "kokoro" or "edge"`);
    return v;
  };
  const fallback = get(merged, ['voice', 'fallbackProvider']);
  const commit = get(merged, ['lemo', 'expectedCommit']);
  const abs = (p: string): string => path.resolve(root, p);
  // tool values with a path separator are paths relative to the config folder; bare names are looked up on PATH
  const tool = (v: string): string => (v !== 'auto' && /[\\/]/.test(v) ? abs(v) : v);
  return {
    version: req<number>(merged, ['version'], 'number', f),
    root,
    lemo: {
      path: abs(req<string>(merged, ['lemo', 'path'], 'string', f)),
      expectedCommit: typeof commit === 'string' && commit ? commit : null,
      python: tool(req<string>(merged, ['lemo', 'python'], 'string', f)),
    },
    tools: {
      node: tool(req<string>(merged, ['tools', 'node'], 'string', f)),
      ffmpeg: tool(req<string>(merged, ['tools', 'ffmpeg'], 'string', f)),
      ffprobe: tool(req<string>(merged, ['tools', 'ffprobe'], 'string', f)),
      python: tool(req<string>(merged, ['tools', 'python'], 'string', f)),
    },
    requirements: {
      node: req<string>(merged, ['requirements', 'node'], 'string', f),
      ffmpeg: req<string>(merged, ['requirements', 'ffmpeg'], 'string', f),
      python: req<string>(merged, ['requirements', 'python'], 'string', f),
    },
    paths: {
      projects: abs(req<string>(merged, ['paths', 'projects'], 'string', f)),
      templates: abs(req<string>(merged, ['paths', 'templates'], 'string', f)),
      themes: abs(req<string>(merged, ['paths', 'themes'], 'string', f)),
      build: abs(req<string>(merged, ['paths', 'build'], 'string', f)),
      out: abs(req<string>(merged, ['paths', 'out'], 'string', f)),
      cache: abs(req<string>(merged, ['paths', 'cache'], 'string', f)),
    },
    render: {
      renderer: req<string>(merged, ['render', 'renderer'], 'string', f),
      workers: workers as number | 'auto',
      fps: req<number>(merged, ['render', 'fps'], 'number', f),
      size: req<string>(merged, ['render', 'size'], 'string', f),
      preferCanvas2d: req<boolean>(merged, ['render', 'preferCanvas2d'], 'boolean', f),
      ...(typeof get(merged, ['render', 'frameEvery']) === 'number' ? { frameEvery: get(merged, ['render', 'frameEvery']) as number } : {}),
      ...(typeof get(merged, ['render', 'posterAt']) === 'number' ? { posterAt: get(merged, ['render', 'posterAt']) as number } : {}),
    },
    output: (() => {
      const o = (isObject(get(merged, ['output'])) ? get(merged, ['output']) : {}) as Record<string, unknown>;
      if (o.video !== undefined && o.video !== 'encode' && o.video !== 'copy') throw new EngineError('CONFIG_INVALID', `${f}: "output.video" must be "encode" or "copy"`);
      if (o.crf !== undefined && !(typeof o.crf === 'number' && o.crf >= 0 && o.crf <= 51)) throw new EngineError('CONFIG_INVALID', `${f}: "output.crf" must be 0–51`);
      const { $comment: _c, ...rest } = o;
      return rest;
    })(),
    voice: {
      defaultProvider: provider('defaultProvider'),
      fallbackProvider: fallback === null || fallback === undefined ? null : provider('fallbackProvider'),
      whisperModel: req<string>(merged, ['voice', 'whisperModel'], 'string', f),
      defaultVoices: isObject(get(merged, ['voice', 'defaultVoices'])) ? (get(merged, ['voice', 'defaultVoices']) as Record<string, Record<string, string>>) : {},
    },
    audio: (() => {
      const a = (isObject(get(merged, ['audio'])) ? get(merged, ['audio']) : {}) as Partial<AudioDefaults>;
      const out = { ...AUDIO_DEFAULTS, ...a, ducking: { ...AUDIO_DEFAULTS.ducking, ...(a.ducking ?? {}) }, sampleRate: 48000 as const };
      if (out.truePeak > 0 || out.targetLufs > -5) throw new EngineError('CONFIG_INVALID', `${f}: audio.truePeak must be ≤ 0 and audio.targetLufs a loudness target in LUFS`);
      return out;
    })(),
    process: {
      defaultTimeoutMs: req<number>(merged, ['process', 'defaultTimeoutMs'], 'number', f),
      maxOutputBytes: req<number>(merged, ['process', 'maxOutputBytes'], 'number', f),
    },
    sources,
  };
}
