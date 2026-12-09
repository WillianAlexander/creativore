// Environment checks for `reel doctor`. Each check is read-only and returns a structured result.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { commitMatches, detectLemo, type LemoInfo } from '../lemo/detect.js';
import { runProcess } from '../process/runner.js';
import { which } from '../process/which.js';
import { formatVersion, parseVersion, satisfies } from '../shared/version.js';

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  detail: string;
  version?: string;
  path?: string;
  hint?: string;
  data?: Record<string, unknown>;
}

const isWin = process.platform === 'win32';
const VERSION_TIMEOUT = 20_000;

/** Runs `<exe> <args>` and parses a version from its first output line. */
async function toolVersion(exe: string, args: string[], cwd: string): Promise<{ version: string | null; path: string | null; raw: string; error?: string }> {
  const r = await runProcess(exe, args, { cwd, timeoutMs: VERSION_TIMEOUT, maxOutputBytes: 64 * 1024 });
  const raw = (r.stdout || r.stderr).split(/\r?\n/)[0]?.trim() ?? '';
  if (!r.ok) return { version: null, path: r.executable, raw, error: r.spawnError?.message ?? (r.timedOut ? 'timed out' : `exit ${r.exitCode}`) };
  const v = parseVersion(raw.replace(/^[^\d]*/, ''));
  return { version: v ? formatVersion(v) : null, path: r.executable, raw };
}

export async function checkNode(cfg: EngineConfig): Promise<CheckResult> {
  const exe = cfg.tools.node === 'auto' ? process.execPath : cfg.tools.node;
  const t = await toolVersion(exe, ['--version'], cfg.root);
  const base = { id: 'node', title: 'Node.js', path: t.path ?? exe };
  if (!t.version) return { ...base, status: 'fail', detail: `cannot run node: ${t.error ?? t.raw}`, hint: 'install Node.js 22 LTS' };
  const ok = satisfies(parseVersion(t.version)!, cfg.requirements.node);
  return {
    ...base, version: t.version, status: ok ? 'ok' : 'fail',
    detail: ok ? `node ${t.version} satisfies ${cfg.requirements.node}` : `node ${t.version} does not satisfy ${cfg.requirements.node}`,
    ...(ok ? {} : { hint: 'install Node.js 22 LTS' }),
  };
}

async function checkFfTool(cfg: EngineConfig, id: 'ffmpeg' | 'ffprobe'): Promise<CheckResult> {
  const exe = cfg.tools[id];
  const t = await toolVersion(exe, ['-version'], cfg.root);
  const hint = isWin
    ? 'install FFmpeg 7+ (e.g. `winget install Gyan.FFmpeg`) or set tools.' + id + ' in engine.local.json / REEL_' + id.toUpperCase()
    : 'install a static FFmpeg 7+ build (https://johnvansickle.com/ffmpeg/) or set REEL_' + id.toUpperCase();
  const base = { id, title: id === 'ffmpeg' ? 'FFmpeg' : 'ffprobe' };
  if (!t.path) return { ...base, status: 'fail', detail: `${exe} not found on PATH`, hint };
  if (!t.version) {
    // git builds print a non-numeric version (e.g. "N-112233-g…"): Lemo's mux.sh lets those through too
    return { ...base, path: t.path, status: t.error ? 'fail' : 'warn', detail: t.error ? `cannot run ${exe}: ${t.error}` : `unrecognised version: ${t.raw}`, hint };
  }
  const ok = satisfies(parseVersion(t.version)!, cfg.requirements.ffmpeg);
  return {
    ...base, path: t.path, version: t.version, status: ok ? 'ok' : 'fail',
    detail: ok ? `${id} ${t.version} satisfies ${cfg.requirements.ffmpeg}` : `${id} ${t.version} is too old (Lemo's mux.sh needs ${cfg.requirements.ffmpeg})`,
    ...(ok ? {} : { hint }),
  };
}

export const checkFfmpeg = (cfg: EngineConfig): Promise<CheckResult> => checkFfTool(cfg, 'ffmpeg');
export const checkFfprobe = (cfg: EngineConfig): Promise<CheckResult> => checkFfTool(cfg, 'ffprobe');

/** System Python (used to create Lemo's venv): the first candidate that satisfies the range wins. */
export async function checkPython(cfg: EngineConfig): Promise<CheckResult> {
  const candidates: Array<[string, string[]]> = cfg.tools.python !== 'auto'
    ? [[cfg.tools.python, ['--version']]]
    : isWin
      ? [['py', ['-3.12', '--version']], ['python', ['--version']], ['python3', ['--version']]]
      : [['python3.12', ['--version']], ['python3', ['--version']], ['python', ['--version']]];
  const seen: string[] = [];
  let fallback: CheckResult | null = null;
  for (const [exe, args] of candidates) {
    const t = await toolVersion(exe, args, cfg.root);
    if (!t.version) continue;
    const label = `${exe}${args.length > 1 ? ' ' + args[0] : ''}`;
    seen.push(`${label} → ${t.version}`);
    if (satisfies(parseVersion(t.version)!, cfg.requirements.python)) {
      return { id: 'python', title: 'Python', status: 'ok', version: t.version, path: t.path ?? exe, detail: `${label} ${t.version} satisfies ${cfg.requirements.python}`, data: { command: [exe, ...args.slice(0, -1)], seen } };
    }
    fallback ??= { id: 'python', title: 'Python', status: 'warn', version: t.version, path: t.path ?? exe, detail: '' };
  }
  const hint = isWin
    ? `the engine pins Python ${cfg.requirements.python}: unpack the python 3.12 NuGet package into .tools/win/python312 and set tools.python in engine.local.json (win32)`
    : `the engine pins Python ${cfg.requirements.python}: install python3.12 (or set tools.python / REEL_PYTHON)`;
  if (fallback) return { ...fallback, detail: `no Python in ${cfg.requirements.python}; found: ${seen.join(', ')}`, hint, data: { seen } };
  return { id: 'python', title: 'Python', status: 'fail', detail: 'no Python interpreter found', hint };
}

export function checkLemo(cfg: EngineConfig, info: LemoInfo): CheckResult {
  const base = { id: 'lemo', title: 'Lemo-Opuscar library', path: info.path };
  if (!info.found) {
    return { ...base, status: 'fail', detail: `not a Lemo-Opuscar library: ${info.reason}`, hint: 'clone https://github.com/lemomo-ai/lemo-opuscar next to reel-engine or set lemo.path / REEL_LIB' };
  }
  const data = { version: info.version, commit: info.commit, expectedCommit: cfg.lemo.expectedCommit, tiers: info.tiers, playwrightCore: info.playwrightCore };
  if (!info.commit) return { ...base, status: 'warn', detail: 'library found, but its git commit could not be read', data };
  const sha = info.commit.sha.slice(0, 12);
  if (cfg.lemo.expectedCommit && !commitMatches(info.commit.sha, cfg.lemo.expectedCommit)) {
    return { ...base, status: 'warn', version: sha, detail: `commit ${sha} differs from the pinned ${cfg.lemo.expectedCommit}`, hint: 'run adapter contract tests before accepting a new Lemo commit, then update lemo.expectedCommit', data };
  }
  return { ...base, status: 'ok', version: sha, detail: `v${info.version ?? '?'} at commit ${sha}${info.commit.ref ? ` (${info.commit.ref})` : ''}${cfg.lemo.expectedCommit ? ', matches pin' : ''}`, data };
}

/** Tracked files changed inside the library (the engine must never modify it). Needs git; skipped without it. */
export async function checkLemoPristine(cfg: EngineConfig, info: LemoInfo): Promise<CheckResult> {
  const base = { id: 'lemo-pristine', title: 'Lemo-Opuscar unmodified' };
  if (!info.found) return { ...base, status: 'skip', detail: 'library not found' };
  if (!which('git')) return { ...base, status: 'skip', detail: 'git not available' };
  // a large checkout on a Windows drive seen from WSL can take ~40 s to stat: allow minutes, report a timeout as such
  const r = await runProcess('git', ['-C', info.path, 'status', '--porcelain', '--untracked-files=no'], { timeoutMs: 5 * 60_000 });
  if (r.timedOut) return { ...base, status: 'warn', detail: 'git status timed out; the library could not be checked (not a modification)' };
  if (!r.ok) {
    const why = r.stderr.trim().split(/\r?\n/)[0] ?? '';
    return { ...base, status: 'warn', detail: `git status failed: ${why || r.spawnError?.message || `exit ${r.exitCode}`}`, ...(/dubious ownership/.test(r.stderr) ? { hint: 'the clone belongs to another OS user (e.g. created from WSL); git safe.directory is needed to inspect it from here' } : {}) };
  }
  const changed = r.stdout.split(/\r?\n/).filter(Boolean);
  return changed.length === 0
    ? { ...base, status: 'ok', detail: 'no tracked file modified' }
    : { ...base, status: 'warn', detail: `${changed.length} tracked file(s) modified`, data: { changed: changed.slice(0, 20) }, hint: 'reel-engine never edits the library; restore it with git in the library folder' };
}

/** Lemo's Python venv: native to this OS, with the core and voice packages importable. */
export async function checkLemoVenv(cfg: EngineConfig, info: LemoInfo): Promise<CheckResult> {
  const base = { id: 'lemo-venv', title: 'Lemo Python venv' };
  const setupHint = 'in the library folder run: sh plugin/skills/lemo-opuscar/scripts/setup.sh deps voice' + (isWin ? ' (from Git Bash)' : '');
  if (!info.found) return { ...base, status: 'skip', detail: 'library not found' };
  if (cfg.lemo.python !== 'auto') info = { ...info, venv: { kind: 'native', python: path.resolve(cfg.root, cfg.lemo.python) } };
  if (info.venv.kind === 'missing') return { ...base, status: 'fail', detail: 'no .venv in the library', hint: setupHint };
  if (info.venv.kind === 'foreign') {
    return { ...base, status: 'fail', path: info.venv.python ?? undefined, detail: `the .venv was created on another OS (${isWin ? 'Linux/WSL' : 'Windows'}) and cannot run here`, hint: `a venv is per-OS; ${setupHint}, or point lemo.python at a venv for this OS (outside the library)` };
  }
  const probe = 'import importlib.util as u, json, sys; m=["numpy","scipy","soundfile","soxr","PIL","kokoro_onnx","edge_tts","faster_whisper","numba"]; print(json.dumps({"python": sys.version.split()[0], "modules": {k: u.find_spec(k) is not None for k in m}}))';
  const r = await runProcess(info.venv.python!, ['-c', probe], { timeoutMs: 60_000 });
  if (!r.ok) return { ...base, status: 'fail', path: info.venv.python ?? undefined, detail: `venv python does not run: ${r.spawnError?.message ?? r.stderr.trim().split(/\r?\n/).pop() ?? `exit ${r.exitCode}`}`, hint: setupHint };
  let parsed: { python: string; modules: Record<string, boolean> };
  try {
    parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '{}') as typeof parsed;
  } catch {
    return { ...base, status: 'fail', path: info.venv.python ?? undefined, detail: 'unexpected probe output', data: { stdout: r.stdout.slice(0, 500) } };
  }
  const core = ['numpy', 'scipy', 'soundfile', 'soxr', 'PIL'];
  const voice = ['kokoro_onnx', 'edge_tts', 'faster_whisper'];
  const missingCore = core.filter(m => !parsed.modules[m]);
  const missingVoice = voice.filter(m => !parsed.modules[m]);
  const pyv = parseVersion(parsed.python);
  if (pyv && !satisfies(pyv, cfg.requirements.python)) {
    return { ...base, status: 'fail', path: info.venv.python ?? undefined, version: parsed.python, detail: `venv uses Python ${parsed.python}; the engine pins ${cfg.requirements.python}`, hint: `recreate the venv with Python 3.12 (README: Lemo Python environments)` };
  }
  const status: CheckStatus = missingCore.length ? 'fail' : missingVoice.length ? 'warn' : 'ok';
  const detail = missingCore.length
    ? `core packages missing: ${missingCore.join(', ')}`
    : missingVoice.length ? `voice packages missing: ${missingVoice.join(', ')}` : `python ${parsed.python}; core + voice packages importable${parsed.modules.numba ? ' (+ music tier)' : ''}`;
  return { ...base, status, path: info.venv.python ?? undefined, version: parsed.python, detail, data: { modules: parsed.modules }, ...(status === 'ok' ? {} : { hint: setupHint }) };
}

function playwrightBrowsersDir(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH && process.env.PLAYWRIGHT_BROWSERS_PATH !== '0') return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (isWin) return path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'ms-playwright');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'ms-playwright');
}

/** The revision of chromium-headless-shell that Lemo's playwright-core expects. */
function expectedHeadlessRevision(info: LemoInfo): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(info.path, 'node_modules', 'playwright-core', 'browsers.json'), 'utf8')) as { browsers: Array<{ name: string; revision: string }> };
    return j.browsers.find(b => b.name === 'chromium-headless-shell')?.revision ?? j.browsers.find(b => b.name === 'chromium')?.revision ?? null;
  } catch {
    return null;
  }
}

/** Chromium headless shell used by Lemo's renderer (installed by setup.sh deps via playwright-core). */
export async function checkChromium(cfg: EngineConfig, info: LemoInfo): Promise<CheckResult> {
  const base = { id: 'chromium', title: 'Chromium (Playwright headless shell)' };
  const hint = isWin
    ? 'in the library folder run: node node_modules/playwright-core/cli.js install chromium-headless-shell'
    : 'in the library folder run: node node_modules/playwright-core/cli.js install --with-deps chromium-headless-shell (or install libnss3/libnspr4)';
  if (process.env.PLAYWRIGHT_CHROME) {
    return fs.existsSync(process.env.PLAYWRIGHT_CHROME)
      ? { ...base, status: 'ok', path: process.env.PLAYWRIGHT_CHROME, detail: 'PLAYWRIGHT_CHROME override' }
      : { ...base, status: 'fail', path: process.env.PLAYWRIGHT_CHROME, detail: 'PLAYWRIGHT_CHROME points to a missing file' };
  }
  if (!info.found) return { ...base, status: 'skip', detail: 'library not found' };
  if (!info.playwrightCore) return { ...base, status: 'fail', detail: "Lemo's node_modules/playwright-core is not installed for this checkout", hint: 'in the library folder run: npm install' };
  const dir = playwrightBrowsersDir();
  const rev = expectedHeadlessRevision(info);
  const exeName = isWin ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir).filter(d => d.startsWith('chromium_headless_shell-'));
  } catch {
    /* no cache dir */
  }
  const found: string[] = [];
  for (const d of entries) {
    for (const sub of safeReaddir(path.join(dir, d))) {
      const exe = path.join(dir, d, sub, exeName);
      if (fs.existsSync(exe)) found.push(exe);
    }
  }
  const match = rev ? found.find(f => f.includes(`chromium_headless_shell-${rev}`)) : found[0];
  const data = { browsersDir: dir, expectedRevision: rev, installed: found, playwrightCore: info.playwrightCore };
  if (!match) {
    return { ...base, status: 'fail', detail: found.length ? `installed revisions do not match playwright-core ${info.playwrightCore} (needs ${rev})` : `no headless shell in ${dir}`, hint, data };
  }
  if (process.platform === 'linux' && which('ldd')) {
    const r = await runProcess('ldd', [match], { timeoutMs: 20_000 });
    const missing = r.stdout.split(/\r?\n/).filter(l => l.includes('not found')).map(l => l.trim().split(' ')[0]!);
    if (missing.length) {
      const ld = process.env.LD_LIBRARY_PATH ? ' (with the current LD_LIBRARY_PATH)' : '';
      return { ...base, status: 'fail', path: match, detail: `missing shared libraries${ld}: ${missing.join(', ')}`, hint, data: { ...data, missingLibs: missing } };
    }
  }
  return { ...base, status: 'ok', path: match, version: rev ?? undefined, detail: `headless shell revision ${rev ?? '?'} for playwright-core ${info.playwrightCore}`, data };
}

function safeReaddir(d: string): string[] {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
}

function sizeMB(p: string): number {
  return Math.round(fs.statSync(p).size / 1e6);
}

function hfHubDir(): string {
  if (process.env.HF_HUB_CACHE) return process.env.HF_HUB_CACHE;
  if (process.env.HF_HOME) return path.join(process.env.HF_HOME, 'hub');
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), '.cache'), 'huggingface', 'hub');
}

/** Local models: Kokoro (default voice, in the library) and the faster-whisper model used by the ASR check. */
export function checkModels(cfg: EngineConfig, info: LemoInfo): CheckResult[] {
  const out: CheckResult[] = [];
  const kokoroBase = { id: 'model-kokoro', title: 'Kokoro TTS model (default voice)' };
  if (!info.found) out.push({ ...kokoroBase, status: 'skip', detail: 'library not found' });
  else if (info.models.kokoroModel && info.models.kokoroVoices) {
    out.push({ ...kokoroBase, status: 'ok', path: info.models.kokoroModel, detail: `kokoro-v1.0.onnx ${sizeMB(info.models.kokoroModel)} MB + voices-v1.0.bin ${sizeMB(info.models.kokoroVoices)} MB` });
  } else {
    out.push({ ...kokoroBase, status: cfg.voice.defaultProvider === 'kokoro' ? 'fail' : 'warn', detail: 'Kokoro model files missing in core/tts/', hint: 'in the library folder run: sh tools/fetch.sh voice' });
  }
  const name = cfg.voice.whisperModel;
  const hub = hfHubDir();
  const dir = path.join(hub, `models--Systran--faster-whisper-${name}`);
  const snapshots = safeReaddir(path.join(dir, 'snapshots'));
  out.push(snapshots.length
    ? { id: 'model-whisper', title: `faster-whisper "${name}" model (ASR check)`, status: 'ok', path: dir, detail: `cached (${snapshots.length} snapshot${snapshots.length > 1 ? 's' : ''})` }
    : { id: 'model-whisper', title: `faster-whisper "${name}" model (ASR check)`, status: 'warn', path: dir, detail: `not cached in ${hub}; it downloads from Hugging Face on first ASR check`, hint: 'pre-download it on a machine with network access before running offline' });
  return out;
}

/** Free space where builds are written (frames, stems and models need several GB). */
export function checkDisk(cfg: EngineConfig): CheckResult {
  const base = { id: 'disk', title: 'Free disk space (build folder)' };
  let probe = cfg.paths.build;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  try {
    const s = fs.statfsSync(probe);
    const gb = (s.bavail * s.bsize) / 1e9;
    return { ...base, path: probe, status: gb >= 10 ? 'ok' : gb >= 3 ? 'warn' : 'fail', detail: `${gb.toFixed(1)} GB free`, ...(gb >= 10 ? {} : { hint: 'a 5-minute 1080p render needs a few GB of scratch space' }) };
  } catch (e) {
    return { ...base, status: 'skip', detail: `cannot read free space: ${(e as Error).message}` };
  }
}

export async function runAllChecks(cfg: EngineConfig): Promise<CheckResult[]> {
  const info = detectLemo(cfg.lemo.path);
  const [node, ffmpeg, ffprobe, python] = await Promise.all([checkNode(cfg), checkFfmpeg(cfg), checkFfprobe(cfg), checkPython(cfg)]);
  const lemo = checkLemo(cfg, info);
  const [pristine, venv, chromium] = await Promise.all([checkLemoPristine(cfg, info), checkLemoVenv(cfg, info), checkChromium(cfg, info)]);
  return [node, ffmpeg, ffprobe, python, lemo, pristine, venv, chromium, ...checkModels(cfg, info), checkDisk(cfg)];
}
