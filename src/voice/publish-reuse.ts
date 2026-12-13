import fs from 'node:fs';
import path from 'node:path';

interface Entry { path: string; stat: fs.Stats }
const same = (a: fs.Stats, b: fs.Stats): boolean => a.dev === b.dev && a.ino === b.ino;
const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException)?.code;
const directory = (at: string): Entry => {
  const stat = fs.lstatSync(at);
  if (!stat.isDirectory() || fs.realpathSync(at) !== at) throw new Error('voice destination parent must be physical');
  return { path: at, stat };
};
const unchanged = (e: Entry): boolean => same(e.stat, fs.lstatSync(e.path));

function checkBytes(fd: number, bytes: Buffer, file: string): void {
  if (fs.fstatSync(fd).size !== bytes.length) throw new Error(`voice output size changed: ${file}`);
  const read = Buffer.alloc(Math.min(64 * 1024, bytes.length));
  for (let at = 0; at < bytes.length;) {
    const n = fs.readSync(fd, read, 0, Math.min(read.length, bytes.length - at), at);
    if (!n || !read.subarray(0, n).equals(bytes.subarray(at, at + n))) throw new Error(`voice output verification failed: ${file}`);
    at += n;
  }
}

function makeParents(parent: string): Entry[] {
  let at = path.parse(parent).root;
  const entries = [directory(at)];
  for (const part of parent.slice(at.length).split(path.sep).filter(Boolean)) {
    at = path.join(at, part);
    try { entries.push(directory(at)); }
    catch (e) {
      if (code(e) !== 'ENOENT') throw e;
      try { fs.mkdirSync(at, { mode: 0o700 }); } catch (e) { if (code(e) !== 'EEXIST') throw e; }
      entries.push(directory(at));
    }
  }
  return entries;
}

/** The final directory itself is an exclusive reservation, never a rename
 * target. Nothing consumes the result until all files and identities verify.
 * Bookends detect observed path changes; Node has no descriptor-relative
 * directory walk here. Cleanup conservatively leaves ambiguous foreign state. */
export function publishVerifiedVoice(voiceDir: string, files: ReadonlyMap<string, Buffer>): void {
  if (!path.isAbsolute(voiceDir) || path.resolve(voiceDir) !== voiceDir) throw new Error('voice destination must be canonical and absolute');
  for (const [rel, bytes] of files) {
    if (!Buffer.isBuffer(bytes) || !/^(?:current\/)?[A-Za-z0-9._-]+$/.test(rel) || rel === 'current' || rel.split('/').some(p => p === '.' || p === '..')) {
      throw new Error(`invalid voice output path: ${rel}`);
    }
  }
  const parents = makeParents(path.dirname(voiceDir));
  const dirs: Entry[] = [], created: Array<Entry & { bytes: Buffer }> = [];
  const checkDirs = (): void => {
    if (![...parents, ...dirs].every(e => unchanged(e) && fs.realpathSync(e.path) === e.path)) throw new Error('voice publication directory identity changed');
  };
  try {
    checkDirs();
    fs.mkdirSync(voiceDir, { mode: 0o700 }); // EEXIST cannot replace any entry.
    dirs.push(directory(voiceDir));
    const current = path.join(voiceDir, 'current');
    for (const [rel, bytes] of files) {
      checkDirs();
      if (rel.startsWith('current/') && dirs.length === 1) {
        fs.mkdirSync(current, { mode: 0o700 });
        dirs.push(directory(current));
      }
      const target = path.join(voiceDir, rel);
      const fd = fs.openSync(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      try {
        const stat = fs.fstatSync(fd);
        created.push({ path: target, stat, bytes });
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    }
    for (const f of created) {
      checkDirs();
      const fd = fs.openSync(f.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || !same(st, f.stat) || st.nlink !== 1) throw new Error('voice publication output identity changed');
        checkBytes(fd, f.bytes, f.path);
        const after = fs.fstatSync(fd);
        if (st.size !== after.size || st.mtimeMs !== after.mtimeMs || st.ctimeMs !== after.ctimeMs) throw new Error('voice publication output changed while verifying');
      } finally { fs.closeSync(fd); }
      if (!unchanged(f)) throw new Error('voice publication output identity changed');
    }
    checkDirs();
  } catch (error) {
    // Never recursively purge a path or enter a directory whose identity changed.
    // If the mkdir lost a race, dirs is empty and the winner is untouched.
    try {
      checkDirs();
      for (const f of created.reverse()) {
        try { if (unchanged(f)) fs.unlinkSync(f.path); } catch { /* leave ambiguous entries */ }
      }
      for (const d of dirs.reverse()) {
        try { if (unchanged(d)) fs.rmdirSync(d.path); } catch { /* leave foreign files */ }
      }
    } catch { /* a path no longer names our tree */ }
    throw error;
  }
}
