// Executable lookup on PATH (with PATHEXT on Windows), without invoking a shell.
import fs from 'node:fs';
import path from 'node:path';

const isWin = process.platform === 'win32';

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolves a command name or path to an absolute executable path, or null.
 * A value containing a path separator is checked as a path (relative to cwd); a bare name is searched on PATH.
 */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string | null {
  const exts = isWin ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(e => e.toLowerCase()) : [''];
  const candidates = (base: string): string[] => {
    if (!isWin) return [base];
    const ext = path.extname(base).toLowerCase();
    return ext && exts.includes(ext) ? [base] : exts.map(e => base + e);
  };
  if (cmd.includes('/') || (isWin && cmd.includes('\\'))) {
    const abs = path.resolve(cwd, cmd);
    return candidates(abs).find(isFile) ?? null;
  }
  const pathVar = env.PATH ?? env.Path ?? '';
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    const hit = candidates(path.join(dir, cmd)).find(isFile);
    if (hit) return hit;
  }
  return null;
}
