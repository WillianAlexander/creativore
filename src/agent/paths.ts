import path from 'node:path';
import os from 'node:os';

export function defaultHome(platform: string, env: NodeJS.ProcessEnv, homedir: string): string {
  if (platform === 'win32') {
    const win = path.win32;
    return win.join(env.LOCALAPPDATA || win.join(homedir, 'AppData', 'Local'), 'ReelEngine', 'Agent');
  }
  const posix = path.posix;
  return posix.join(env.XDG_DATA_HOME || posix.join(homedir, '.local', 'share'), 'reel-engine', 'agent');
}

export function resolveHome(cfg: { home: string | null }, env: NodeJS.ProcessEnv, repoRoot: string, platform = process.platform, homedir = os.homedir()): string {
  const selected = env.REEL_AGENT_HOME || cfg.home || defaultHome(platform, env, homedir);
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return pathApi.isAbsolute(selected) ? pathApi.normalize(selected) : pathApi.resolve(repoRoot, selected);
}
