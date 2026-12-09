import fs from 'node:fs';
import path from 'node:path';
import { currentIdentity } from './identity.js';

const delay = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

export function writeFileAtomic(file: string, data: string | Buffer): void {
  const dir = path.dirname(file);
  const temporary = path.join(dir, `.${path.basename(file)}.${currentIdentity().instanceId}.tmp`);
  try {
    const fd = fs.openSync(temporary, 'w');
    try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    for (let attempt = 0; ; attempt += 1) {
      try { fs.renameSync(temporary, file); break; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '') || attempt >= 9) throw error;
        delay(10 + attempt * 5);
      }
    }
    if (process.platform === 'linux') {
      const fd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(fd); }
      catch (error) {
        if (!['EISDIR', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      } finally { fs.closeSync(fd); }
    }
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch { /* no temporary file remains */ }
    throw error;
  }
}

const TRANSIENT = ['EPERM', 'EBUSY', 'EACCES'];

/**
 * Renames a directory, retrying on Windows while antivirus or indexing briefly holds files inside it.
 * An existing target is never retried: on Windows renaming onto a folder fails with EPERM, and callers treat that as a conflict.
 */
export function renameDirWithRetry(from: string, to: string, rename: (a: string, b: string) => void = fs.renameSync, platform = process.platform): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (platform !== 'win32' || !TRANSIENT.includes(code) || fs.existsSync(to) || attempt >= 9) throw error;
      delay(20 + attempt * 20);
    }
  }
}

export function appendLine(file: string, line: string): void {
  if (line.includes('\n')) throw new Error('line must not contain a newline');
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, `${line}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
