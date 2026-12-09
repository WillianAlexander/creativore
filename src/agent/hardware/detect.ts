import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess as defaultRunProcess, type RunResult } from '../../process/runner.js';
import { which } from '../../process/which.js';
import { parseCgroupCpuMax, parseCgroupMemoryMax, parseCimVideoControllers, parseDrmCards, parseLspci, parseNvidiaSmi, type DrmCardEntry, type GpuFact } from './parse.js';

export interface HardwareFacts {
  host: { status: 'ok' | 'unknown'; platform: string | null; arch: string | null; release: string | null; wsl: boolean | null; container: boolean | 'unknown' };
  cpu: { status: 'ok' | 'unknown'; model: string | null; logical: number | null; cgroupCpus: number | null };
  memory: { status: 'ok' | 'unknown'; totalMb: number | null; freeMb: number | null; cgroupLimitMb: number | null };
  disk: { status: 'ok' | 'unknown'; path: string | null; freeMb: number | null; totalMb: number | null; reason?: string };
  gpus: { status: 'ok' | 'unknown'; items: GpuFact[]; sources: Record<string, 'ok' | 'unknown'>; reason?: string };
}
type FsReaders = Pick<typeof fs, 'readFileSync' | 'existsSync' | 'readdirSync' | 'statSync' | 'statfsSync'>;
export interface DetectHardwareOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runProcess?: typeof defaultRunProcess;
  fs?: FsReaders;
  homeForDisk: string;
}
const mb = (bytes: number): number => bytes / 1048576;
function readText(readers: FsReaders, p: string): string { return readers.readFileSync(p, 'utf8') as string; }
function nearestExistingPath(readers: FsReaders, target: string): string | null {
  let current = path.resolve(target);
  for (;;) { try { if (readers.statSync(current).isDirectory()) return current; } catch { /* walk to nearest existing parent */ }
    const parent = path.dirname(current); if (parent === current) return null; current = parent;
  }
}
function linuxGpus(readers: FsReaders): { items: GpuFact[]; sources: Record<string, 'ok' | 'unknown'> } {
  const sources: Record<string, 'ok' | 'unknown'> = { drm: 'unknown', 'nvidia-smi': 'unknown', lspci: 'unknown' }; const items: GpuFact[] = [];
  try {
    const cards = readers.readdirSync('/sys/class/drm').filter(name => /^card\d+$/.test(String(name)));
    const entries: DrmCardEntry[] = cards.map(name => {
      const base = `/sys/class/drm/${String(name)}/device`;
      try { return { card: String(name), vendor: readText(readers, `${base}/vendor`), device: readText(readers, `${base}/device`), uevent: (() => { try { return readText(readers, `${base}/uevent`); } catch { return ''; } })() }; }
      catch { return { card: String(name) }; }
    });
    items.push(...parseDrmCards(entries)); sources.drm = 'ok';
  } catch { sources.drm = 'unknown'; }
  return { items, sources };
}
export async function detectHardware(opts: DetectHardwareOptions): Promise<HardwareFacts> {
  const platform = opts.platform ?? process.platform; const env = opts.env ?? process.env; const readers = opts.fs ?? fs;
  const release = (() => { try { return os.release(); } catch { return null; } })();
  const wsl = platform === 'linux' ? /microsoft/i.test(release ?? '') || Boolean(env.WSL_DISTRO_NAME) : false;
  let container: boolean | 'unknown' = platform === 'win32' ? false : 'unknown';
  if (platform === 'linux') {
    try { if (readers.existsSync('/.dockerenv')) container = true; else { const cgroup = readText(readers, '/proc/1/cgroup'); container = /docker|kubepods|containerd|lxc/i.test(cgroup); } } catch { container = 'unknown'; }
  }
  const cpus = (() => { try { return os.cpus(); } catch { return []; } })();
  let cgroupCpus: number | null = null; let cgroupLimitMb: number | null = null;
  if (platform === 'linux') {
    try { cgroupCpus = parseCgroupCpuMax(readText(readers, '/sys/fs/cgroup/cpu.max')); } catch { cgroupCpus = null; }
    try { cgroupLimitMb = parseCgroupMemoryMax(readText(readers, '/sys/fs/cgroup/memory.max')); } catch { cgroupLimitMb = null; }
  }
  const diskPath = nearestExistingPath(readers, opts.homeForDisk);
  let disk: HardwareFacts['disk'] = { status: 'unknown', path: null, freeMb: null, totalMb: null, reason: diskPath ? 'free space could not be read' : 'no existing folder on the home path' };
  if (diskPath) try {
    const stat = readers.statfsSync(diskPath);
    let safePath = diskPath;
    const privateValues = [(() => { try { return os.userInfo().username; } catch { return ''; } })(), (() => { try { return os.hostname(); } catch { return ''; } })()].filter(Boolean).map(value => value.toLowerCase());
    safePath = safePath.split(/[\\/]/).map(segment => privateValues.includes(segment.toLowerCase()) ? '~' : segment).join(path.sep);
    disk = { status: 'ok', path: safePath, freeMb: mb(Number(stat.bavail) * Number(stat.bsize)), totalMb: mb(Number(stat.blocks) * Number(stat.bsize)) };
  } catch { /* retain unknown */ }
  const gpus: HardwareFacts['gpus'] = { status: 'unknown', items: [], sources: {} };
  if (platform === 'win32') {
    gpus.sources.cim = 'unknown';
    const result = await (opts.runProcess ?? defaultRunProcess)('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,AdapterRAM,DriverVersion,PNPDeviceID | ConvertTo-Json -Compress'], { timeoutMs: 10_000 });
    if (!result.spawnError && result.ok) { gpus.items.push(...parseCimVideoControllers(result.stdout)); gpus.sources.cim = 'ok'; }
  } else if (platform === 'linux') {
    const detected = linuxGpus(readers); gpus.items.push(...detected.items); gpus.sources = detected.sources;
    for (const [tool, source, args, parse] of [
      ['nvidia-smi', 'nvidia-smi', ['--query-gpu=name,memory.total,driver_version,pci.device_id', '--format=csv,noheader,nounits'], parseNvidiaSmi],
      ['lspci', 'lspci', ['-mm', '-nn'], parseLspci],
    ] as const) {
      if (!which(tool, env)) continue;
      try { const result = await (opts.runProcess ?? defaultRunProcess)(tool, args, { timeoutMs: 5000 }); if (result.ok) { gpus.items.push(...parse(result.stdout)); gpus.sources[source] = 'ok'; } } catch { /* unknown source */ }
    }
  }
  const unique = new Map<string, GpuFact>();
  for (const gpu of gpus.items) {
    if (!gpu.vendorId || !gpu.deviceId) { unique.set(`${gpu.source}:${unique.size}`, gpu); continue; }
    const key = `${gpu.vendorId}:${gpu.deviceId}`; const previous = unique.get(key);
    if (!previous) unique.set(key, gpu); else if (!previous.driver && gpu.driver) unique.set(key, { ...previous, driver: gpu.driver });
  }
  gpus.items = [...unique.values()];
  gpus.status = Object.values(gpus.sources).includes('ok') ? 'ok' : 'unknown';
  if (gpus.status === 'unknown') gpus.reason = 'no GPU source could be read';
  const total = (() => { try { return mb(os.totalmem()); } catch { return null; } })();
  const free = (() => { try { return mb(os.freemem()); } catch { return null; } })();
  return {
    host: { status: release ? 'ok' : 'unknown', platform, arch: (() => { try { return os.arch(); } catch { return null; } })(), release, wsl, container },
    cpu: { status: cpus.length ? 'ok' : 'unknown', model: cpus[0]?.model ?? null, logical: cpus.length || null, cgroupCpus },
    memory: { status: total !== null ? 'ok' : 'unknown', totalMb: total, freeMb: free, cgroupLimitMb }, disk, gpus,
  };
}
