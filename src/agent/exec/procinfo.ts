import fs from 'node:fs';
import { runProcess } from '../../process/runner.js';

export interface ProcessInfo {
  status: 'exists' | 'gone' | 'unknown';
  processStart: string | null;
  commandLine: string | null;
}

export type ProcessRunner = typeof runProcess;

function linuxProcessInfo(pid: number): ProcessInfo {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return { status: 'unknown', processStart: null, commandLine: null };
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const processStart = fields[19];
    const commandLine = fs.readFileSync(`/proc/${pid}/cmdline`)
      .toString('utf8')
      .replace(/\0/g, ' ')
      .trim();
    if (!processStart) return { status: 'unknown', processStart: null, commandLine };
    return { status: 'exists', processStart, commandLine };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return { status: 'gone', processStart: null, commandLine: null };
    return { status: 'unknown', processStart: null, commandLine: null };
  }
}

/**
 * Inspect a process on macOS with `ps`, using separated arguments and no shell.
 * `lstart` is the full start date (e.g. "Thu Dec 10 16:49:16 2026"), always five
 * whitespace-separated tokens, so the fixed layout is: pid, stat, lstart(5), command(rest).
 * Precision note: `lstart` has one-second resolution, so a PID reused within the same
 * wall-clock second cannot be told apart by start date alone — the same coarse limit the
 * Linux jiffies source has. Marker and hostname checks in classifyLease are the backstop.
 */
async function darwinProcessInfo(pid: number, runner: ProcessRunner): Promise<ProcessInfo> {
  const result = await runner('ps', ['-ww', '-o', 'pid=,stat=,lstart=,command=', '-p', String(pid)], { timeoutMs: 10000 });
  if (result.spawnError || result.timedOut || result.aborted) return { status: 'unknown', processStart: null, commandLine: null };
  const text = result.stdout.trim();
  if (!text) {
    // ps found no such process (exit 1, empty stdout) → gone; any other exit with no row → unverifiable.
    return result.exitCode === 0 || result.exitCode === 1
      ? { status: 'gone', processStart: null, commandLine: null }
      : { status: 'unknown', processStart: null, commandLine: null };
  }
  const tokens = text.split(/\r?\n/)[0]!.trim().split(/\s+/);
  if (tokens.length < 7 || Number(tokens[0]) !== pid) return { status: 'unknown', processStart: null, commandLine: null };
  // A zombie has already terminated and is only awaiting reaping: it is never a live render process.
  if ((tokens[1] ?? '').startsWith('Z')) return { status: 'gone', processStart: null, commandLine: null };
  const processStart = tokens.slice(2, 7).join(' ');
  const commandLine = tokens.slice(7).join(' ') || null;
  return { status: 'exists', processStart, commandLine };
}

export async function inspectProcess(
  pid: number,
  options: { runProcess?: ProcessRunner } = {},
): Promise<ProcessInfo> {
  if (!Number.isInteger(pid) || pid < 1) return { status: 'unknown', processStart: null, commandLine: null };
  if (process.platform === 'linux') return linuxProcessInfo(pid);
  const runner = options.runProcess ?? runProcess;
  if (process.platform === 'darwin') return darwinProcessInfo(pid, runner);
  if (process.platform !== 'win32') return { status: 'unknown', processStart: null, commandLine: null };

  const command = "Get-CimInstance Win32_Process -Filter 'ProcessId=<pid>' | Select-Object ProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress"
    .replace('<pid>', String(pid));
  const result = await runner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { timeoutMs: 10000 });
  if (!result.ok) return { status: 'unknown', processStart: null, commandLine: null };
  if (!result.stdout.trim()) return { status: 'gone', processStart: null, commandLine: null };

  try {
    const row = JSON.parse(result.stdout) as { ProcessId?: number; CreationDate?: unknown; CommandLine?: unknown };
    if (Number(row.ProcessId) !== pid) return { status: 'gone', processStart: null, commandLine: null };
    const processStart = row.CreationDate == null ? null : String(row.CreationDate);
    const commandLine = typeof row.CommandLine === 'string' ? row.CommandLine : null;
    if (!processStart || !commandLine) return { status: 'exists', processStart, commandLine };
    return { status: 'exists', processStart, commandLine };
  } catch {
    return { status: 'unknown', processStart: null, commandLine: null };
  }
}

export async function processStartOf(pid: number): Promise<string | null> {
  const info = await inspectProcess(pid);
  return info.status === 'exists' ? info.processStart : null;
}

/**
 * Report whether `pid` is the leader of its own process group, so the caller may safely
 * signal the whole group with `-pid`. A false result means we could not prove leadership,
 * so only the single PID is signaled — never another group's processes.
 */
async function isGroupLeader(pid: number, runner: ProcessRunner): Promise<boolean> {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
      const group = Number(fields[2]);
      return Number.isInteger(group) && group === pid;
    } catch {
      return false;
    }
  }
  if (process.platform === 'darwin') {
    const result = await runner('ps', ['-o', 'pgid=', '-p', String(pid)], { timeoutMs: 10000 });
    if (!result.ok) return false;
    const group = Number(result.stdout.trim());
    return Number.isInteger(group) && group === pid;
  }
  return false;
}

/** Call only after the caller has verified this process identity; otherwise unrelated processes may be killed. */
export async function killProcessTree(pid: number, options: { runProcess?: ProcessRunner } = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid < 1) return;
  const runner = options.runProcess ?? runProcess;
  if (process.platform === 'win32') {
    await runner('taskkill', ['/pid', String(pid), '/T', '/F']);
    return;
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;

  // Signal the whole process group only when this PID is proven to be its leader; otherwise
  // a reparented PID's stale pgid could point at an unrelated group, so signal just the PID.
  const groupLeader = await isGroupLeader(pid, runner);
  const target = groupLeader ? -pid : pid;
  try { process.kill(target, 'SIGTERM'); } catch { return; }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
    try { process.kill(pid, 0); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    }
  }
  try { process.kill(target, 'SIGKILL'); } catch { /* the process or group already exited */ }
}
