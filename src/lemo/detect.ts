// Read-only detection of the Lemo-Opuscar library: location, commit, installed package tiers, venv, models.
// Nothing here writes inside the library.
import fs from 'node:fs';
import path from 'node:path';

export interface GitCommit {
  sha: string;
  /** Branch ref when HEAD points to one (e.g. "refs/heads/main"), null when detached. */
  ref: string | null;
}

export interface LemoInfo {
  path: string;
  found: boolean;
  /** Why it is not considered the library (when found = false). */
  reason?: string;
  version: string | null;
  commit: GitCommit | null;
  /** Package tiers installed by setup.sh deps (marker files). */
  tiers: { node: boolean; core: boolean; voice: boolean; music: boolean };
  venv: {
    /** "native" = usable on this OS; "foreign" = created on another OS (e.g. a WSL venv seen from Windows); "missing". */
    kind: 'native' | 'foreign' | 'missing';
    python: string | null;
  };
  playwrightCore: string | null;
  models: { kokoroModel: string | null; kokoroVoices: string | null };
}

const LIB_MARKERS = ['AGENTS.md', 'core/render/video.mjs', 'core/render/mux.sh', 'core/tts/tts.py'];

function exists(p: string): boolean {
  return fs.existsSync(p);
}

/** True for a path that exists even as a dangling symlink. */
function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function readText(p: string): string | null {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

export function isLemoLibrary(dir: string): boolean {
  return LIB_MARKERS.every(m => exists(path.join(dir, m)));
}

/** Locates the git directory of a checkout (a ".git" folder, or a ".git" file with "gitdir: …" for worktrees). */
function gitDir(repo: string): string | null {
  const dotGit = path.join(repo, '.git');
  let st: fs.Stats;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return dotGit;
  const m = /^gitdir:\s*(.+)\s*$/m.exec(readText(dotGit) ?? '');
  return m ? path.resolve(repo, m[1]!) : null;
}

/** Reads HEAD's commit from the .git files directly (no git binary needed: works on a bare VPS). */
export function readGitCommit(repo: string): GitCommit | null {
  const gd = gitDir(repo);
  if (!gd) return null;
  const head = readText(path.join(gd, 'HEAD'))?.trim();
  if (!head) return null;
  if (/^[0-9a-f]{40,64}$/.test(head)) return { sha: head, ref: null };
  const m = /^ref:\s*(\S+)$/.exec(head);
  if (!m) return null;
  const ref = m[1]!;
  // worktrees keep refs in the common dir
  const common = readText(path.join(gd, 'commondir'))?.trim();
  const dirs = [gd, ...(common ? [path.resolve(gd, common)] : [])];
  for (const d of dirs) {
    const loose = readText(path.join(d, ...ref.split('/')))?.trim();
    if (loose && /^[0-9a-f]{40,64}$/.test(loose)) return { sha: loose, ref };
  }
  for (const d of dirs) {
    const packed = readText(path.join(d, 'packed-refs'));
    if (!packed) continue;
    for (const line of packed.split(/\r?\n/)) {
      const [sha, name] = line.split(' ');
      if (name === ref && sha && /^[0-9a-f]{40,64}$/.test(sha)) return { sha, ref };
    }
  }
  return null;
}

export function commitMatches(actual: string, expected: string): boolean {
  const a = actual.toLowerCase();
  const e = expected.toLowerCase();
  return e.length >= 7 && (a.startsWith(e) || e.startsWith(a));
}

function venvInfo(lib: string): LemoInfo['venv'] {
  const winPy = path.join(lib, '.venv', 'Scripts', 'python.exe');
  const posixPy = path.join(lib, '.venv', 'bin', 'python');
  const onWin = process.platform === 'win32';
  const native = onWin ? winPy : posixPy;
  const foreign = onWin ? posixPy : winPy;
  // A Windows venv made by setup.sh (Git Bash) also gets a bin/python shim; the real interpreter decides.
  if (exists(native)) return { kind: 'native', python: native };
  if (lexists(foreign)) return { kind: 'foreign', python: foreign };
  // A Linux venv seen from Windows: bin/python is a symlink to /usr/bin/… that Windows cannot follow (or read at all),
  // but pyvenv.cfg is a plain file, so the venv is there, just not for this OS.
  if (exists(path.join(lib, '.venv', 'pyvenv.cfg'))) return { kind: 'foreign', python: null };
  return { kind: 'missing', python: null };
}

export function detectLemo(libPath: string): LemoInfo {
  const p = path.resolve(libPath);
  const empty: Omit<LemoInfo, 'path' | 'found'> = {
    version: null, commit: null, tiers: { node: false, core: false, voice: false, music: false },
    venv: { kind: 'missing', python: null }, playwrightCore: null, models: { kokoroModel: null, kokoroVoices: null },
  };
  if (!exists(p)) return { path: p, found: false, reason: 'folder does not exist', ...empty };
  if (!isLemoLibrary(p)) return { path: p, found: false, reason: `missing library markers (${LIB_MARKERS.join(', ')})`, ...empty };

  let version: string | null = null;
  try {
    version = (JSON.parse(readText(path.join(p, 'package.json')) ?? '{}') as { version?: string }).version ?? null;
  } catch {
    version = null;
  }
  let playwrightCore: string | null = null;
  try {
    playwrightCore = (JSON.parse(readText(path.join(p, 'node_modules', 'playwright-core', 'package.json')) ?? '{}') as { version?: string }).version ?? null;
  } catch {
    playwrightCore = null;
  }
  const file = (...parts: string[]): string | null => (exists(path.join(p, ...parts)) ? path.join(p, ...parts) : null);
  return {
    path: p,
    found: true,
    version,
    commit: readGitCommit(p),
    tiers: {
      node: exists(path.join(p, 'node_modules', '.lemo-ok')),
      core: exists(path.join(p, '.venv', '.lemo-core')),
      voice: exists(path.join(p, '.venv', '.lemo-voice')),
      music: exists(path.join(p, '.venv', '.lemo-music')),
    },
    venv: venvInfo(p),
    playwrightCore,
    models: { kokoroModel: file('core', 'tts', 'kokoro-v1.0.onnx'), kokoroVoices: file('core', 'tts', 'voices-v1.0.bin') },
  };
}
