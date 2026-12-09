import fs from 'node:fs';
import path from 'node:path';
import { AgentError } from '../errors.js';

function unsafe(message: string): never {
  throw new AgentError('PATH_UNSAFE', message);
}

function realpathWithMissing(target: string): string {
  const resolved = path.resolve(target);
  let current = resolved;
  const missing: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) unsafe(`cannot resolve path: ${target}`);
    missing.unshift(path.basename(current));
    current = parent;
  }
  return path.resolve(fs.realpathSync(current), ...missing);
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

export function assertInside(root: string, target: string): void {
  const canonicalRoot = realpathWithMissing(root);
  const canonicalTarget = realpathWithMissing(target);
  if (!inside(canonicalRoot, canonicalTarget)) unsafe(`path is outside root: ${target}`);
}

export function assertNoLinks(root: string, target: string): void {
  assertInside(root, target);
  const base = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const relative = path.relative(base, resolvedTarget);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) unsafe(`path is outside root: ${target}`);
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) unsafe(`symbolic link or junction in path: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      break;
    }
  }
}

export function jobDirFor(home: string, id: string): string {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(id)) unsafe(`invalid job id: ${id}`);
  return path.join(home, 'jobs', id);
}
