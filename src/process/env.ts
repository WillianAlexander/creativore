// Child-process environment with the configured tools first on PATH (Lemo's scripts call bare `ffmpeg`/`ffprobe`).
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';

export function envWithTools(cfg: EngineConfig, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const dirs = [cfg.tools.ffmpeg, cfg.tools.ffprobe].filter(t => path.isAbsolute(t)).map(t => path.dirname(t));
  if (dirs.length) {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH';
    env[key] = [...new Set(dirs), env[key] ?? ''].join(path.delimiter);
  }
  return env;
}
