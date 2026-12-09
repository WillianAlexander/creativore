// Process runner: the single way the engine starts external tools (Lemo scripts, ffmpeg, python, node).
// - never uses a shell: arguments are passed as an array, so spaces, quotes, & | ; reach the program literally;
// - refuses .cmd/.bat on Windows (they can only run through cmd.exe, which re-parses arguments);
// - bounded output capture (keeps the tail), timeout and AbortSignal, killing the whole process tree;
// - never throws for a failed tool: the result says what happened; runChecked() turns failure into an EngineError.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { EngineError } from '../shared/errors.js';
import { which } from './which.js';

export interface RunOptions {
  cwd?: string;
  /** Environment for the child. Defaults to process.env. Use extraEnv to add variables on top of it. */
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  /** 0 or undefined = no timeout. */
  timeoutMs?: number;
  /** Bytes kept per stream (the tail). Default 4 MiB. */
  maxOutputBytes?: number;
  /** Written to stdin, then stdin is closed. Without it stdin is closed immediately. */
  input?: string | Buffer;
  signal?: AbortSignal;
  /** Called with each complete stdout/stderr line as it arrives (progress reporting). */
  onLine?: (stream: 'stdout' | 'stderr', line: string) => void;
  /** Grace period between the polite kill and the forced kill on POSIX. */
  killGraceMs?: number;
  /** Called once with the child's PID right after it started; never called when it could not start. Errors it throws are ignored. */
  onSpawn?: (pid: number) => void;
}

export interface RunResult {
  command: string;
  args: string[];
  cwd: string;
  /** Resolved executable path, or null when it could not be found. */
  executable: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  timedOut: boolean;
  aborted: boolean;
  /** Set when the process could not be started (missing executable, refused .cmd, spawn error). */
  spawnError: { code: string; message: string } | null;
  ok: boolean;
}

const DEFAULT_MAX = 4 * 1024 * 1024;
const isWin = process.platform === 'win32';

class TailBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(b: Buffer): void {
    this.chunks.push(b);
    this.size += b.length;
    while (this.size > this.max && this.chunks.length > 0) {
      const first = this.chunks[0]!;
      const excess = this.size - this.max;
      if (first.length <= excess) {
        this.chunks.shift();
        this.size -= first.length;
      } else {
        this.chunks[0] = first.subarray(excess);
        this.size -= excess;
      }
      this.truncated = true;
    }
  }
  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function lineSplitter(stream: 'stdout' | 'stderr', cb: RunOptions['onLine']): (b: Buffer) => void {
  if (!cb) return () => {};
  let rest = '';
  return (b: Buffer) => {
    rest += b.toString('utf8');
    const lines = rest.split(/\r?\n/);
    rest = lines.pop() ?? '';
    for (const l of lines) cb(stream, l);
  };
}

function killTree(child: ChildProcess, graceMs: number): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (isWin) {
    // /T kills the child's descendants (e.g. Chromium or ffmpeg started by a Node script), /F forces it.
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  // The child was started detached, so it leads its own process group: signal the whole group.
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  const t = setTimeout(() => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }, graceMs);
  t.unref();
}

export function runProcess(command: string, args: readonly string[] = [], opts: RunOptions = {}): Promise<RunResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const env = { ...(opts.env ?? process.env), ...(opts.extraEnv ?? {}) };
  const max = opts.maxOutputBytes ?? DEFAULT_MAX;
  const started = Date.now();
  const base = { command, args: [...args], cwd };

  const failStart = (code: string, message: string, executable: string | null): Promise<RunResult> =>
    Promise.resolve({
      ...base, executable, exitCode: null, signal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
      durationMs: Date.now() - started, timedOut: false, aborted: false, spawnError: { code, message }, ok: false,
    });

  const executable = which(command, env, cwd);
  if (!executable) return failStart('ENOENT', `executable not found: ${command}`, null);
  if (isWin && /\.(cmd|bat)$/i.test(executable)) {
    return failStart('EUNSAFE', `refusing to run ${executable}: .cmd/.bat files need a shell; call the underlying program instead`, executable);
  }
  if (opts.signal?.aborted) return failStart('ABORT_ERR', 'aborted before start', executable);

  return new Promise<RunResult>(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        cwd, env, shell: false, windowsHide: true, detached: !isWin, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      resolve({
        ...base, executable, exitCode: null, signal: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false,
        durationMs: Date.now() - started, timedOut: false, aborted: false, spawnError: { code: err.code ?? 'SPAWN', message: err.message }, ok: false,
      });
      return;
    }
    if (child.pid !== undefined && opts.onSpawn) {
      try {
        opts.onSpawn(child.pid);
      } catch {
        /* the callback is informational; the process keeps being supervised */
      }
    }

    const out = new TailBuffer(max);
    const err = new TailBuffer(max);
    const outLines = lineSplitter('stdout', opts.onLine);
    const errLines = lineSplitter('stderr', opts.onLine);
    let timedOut = false;
    let aborted = false;
    let spawnError: RunResult['spawnError'] = null;
    let settled = false;
    const grace = opts.killGraceMs ?? 2000;

    child.stdout?.on('data', (b: Buffer) => { out.push(b); outLines(b); });
    child.stderr?.on('data', (b: Buffer) => { err.push(b); errLines(b); });
    child.stdin?.on('error', () => { /* the child may exit before reading its input */ });
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();

    const timer = opts.timeoutMs && opts.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; killTree(child, grace); }, opts.timeoutMs)
      : null;
    const onAbort = (): void => { aborted = true; killTree(child, grace); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve({
        ...base, executable, exitCode, signal, stdout: out.text(), stderr: err.text(),
        stdoutTruncated: out.truncated, stderrTruncated: err.truncated, durationMs: Date.now() - started,
        timedOut, aborted, spawnError,
        ok: exitCode === 0 && !timedOut && !aborted && spawnError === null,
      });
    };
    child.on('error', (e: NodeJS.ErrnoException) => {
      spawnError = { code: e.code ?? 'SPAWN', message: e.message };
      finish(null, null);
    });
    child.on('close', (code, sig) => finish(code, sig));
  });
}

/** Like runProcess, but throws an EngineError when the tool did not exit 0. */
export async function runChecked(command: string, args: readonly string[] = [], opts: RunOptions = {}): Promise<RunResult> {
  const r = await runProcess(command, args, opts);
  if (r.ok) return r;
  const shown = [command, ...args].join(' ');
  if (r.spawnError) throw new EngineError('PROCESS_SPAWN_FAILED', `${shown}: ${r.spawnError.message}`);
  if (r.timedOut) throw new EngineError('PROCESS_TIMEOUT', `${shown}: timed out after ${opts.timeoutMs} ms`);
  const tail = r.stderr.trim().split(/\r?\n/).slice(-5).join('\n');
  throw new EngineError('PROCESS_FAILED', `${shown}: exit ${r.exitCode ?? r.signal}${tail ? `\n${tail}` : ''}`);
}
