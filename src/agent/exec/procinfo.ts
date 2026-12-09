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

export async function inspectProcess(
  pid: number,
  options: { runProcess?: ProcessRunner } = {},
): Promise<ProcessInfo> {
  if (!Number.isInteger(pid) || pid < 1) return { status: 'unknown', processStart: null, commandLine: null };
  if (process.platform === 'linux') return linuxProcessInfo(pid);
  if (process.platform !== 'win32') return { status: 'unknown', processStart: null, commandLine: null };

  const runner = options.runProcess ?? runProcess;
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

function posixGroupId(pid: number): number | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
    const group = Number(fields[2]);
    return Number.isInteger(group) ? group : null;
  } catch {
    return null;
  }
}

/** Call only after the caller has verified this process identity; otherwise unrelated processes may be killed. */
export async function killProcessTree(pid: number, options: { runProcess?: ProcessRunner } = {}): Promise<void> {
  if (!Number.isInteger(pid) || pid < 1) return;
  if (process.platform === 'win32') {
    const runner = options.runProcess ?? runProcess;
    await runner('taskkill', ['/pid', String(pid), '/T', '/F']);
    return;
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;

  const groupLeader = posixGroupId(pid) === pid;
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
