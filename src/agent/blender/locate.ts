import fs from 'node:fs';
import path from 'node:path';
import type { AgentConfig } from '../config.js';

export type BlenderSource = 'env' | 'config' | 'default';

export interface LocateBlenderOptions {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
}

/** Locate Blender from explicit agent configuration, never from a job. */
export function locateBlender(
  cfg: AgentConfig,
  opts: LocateBlenderOptions,
): { path: string; source: BlenderSource } | null {
  const env = opts.env ?? process.env;
  if (env.REEL_AGENT_BLENDER) {
    return { path: env.REEL_AGENT_BLENDER, source: 'env' };
  }

  if (cfg.blender.path) {
    const configuredPath = path.isAbsolute(cfg.blender.path)
      ? cfg.blender.path
      : path.resolve(opts.repoRoot, cfg.blender.path);
    return { path: configuredPath, source: 'config' };
  }

  // macOS installs Blender as an app bundle at a fixed absolute path, not inside the repo.
  if (opts.platform === 'darwin') {
    const macDefault = '/Applications/Blender.app/Contents/MacOS/Blender';
    return fs.existsSync(macDefault) ? { path: macDefault, source: 'default' } : null;
  }

  const relativePath = opts.platform === 'win32'
    ? '.tools/win/blender-4.5.17-windows-x64/blender.exe'
    : opts.platform === 'linux'
      ? '.tools/linux/blender-4.5.17-linux-x64/blender'
      : null;
  if (!relativePath) return null;

  const candidate = path.join(opts.repoRoot, relativePath);
  return fs.existsSync(candidate) ? { path: candidate, source: 'default' } : null;
}

/** Return the extra environment needed to load packaged Linux Blender libraries. */
export function blenderEnv(
  repoRoot: string,
  platform = process.platform,
): Record<string, string> {
  if (platform !== 'linux') return {};

  const libraries = path.join(repoRoot, '.tools/linux/libs/usr/lib/x86_64-linux-gnu');
  if (!fs.existsSync(libraries)) return {};

  const existing = process.env.LD_LIBRARY_PATH;
  return {
    LD_LIBRARY_PATH: `${libraries}${existing ? `:${existing}` : ''}`,
  };
}
