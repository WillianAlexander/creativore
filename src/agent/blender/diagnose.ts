import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runProcess as defaultRunProcess } from '../../process/runner.js';
import { parseVersion, satisfies } from '../../shared/version.js';
import type { AgentConfig } from '../config.js';
import { blenderEnv, locateBlender } from './locate.js';

const BACKENDS = ['CPU', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI', 'METAL'] as const;
type BackendName = typeof BACKENDS[number];
type BackendStatus = 'verified' | 'failed' | 'unlisted' | 'skipped';
type EeveeStatus = 'verified' | 'failed' | 'skipped';

export interface BackendResult {
  status: BackendStatus;
  devices: string[];
  ms: number | null;
  error: string | null;
}

export interface EeveeResult {
  exploratory: true;
  status: EeveeStatus;
  glRenderer: string | null;
  software: boolean | null;
  ms: number | null;
  error: string | null;
}

export interface BlenderFacts {
  status: 'ok' | 'missing' | 'version-mismatch' | 'unknown';
  path: string | null;
  version: string | null;
  hash: string | null;
  python: string | null;
  requires: string | null;
  size?: number;
  mtimeMs?: number;
}

export interface DiagnoseBlenderOptions {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  platform?: string;
  verify: boolean;
  workDir: string;
  runProcess?: typeof defaultRunProcess;
  signal?: AbortSignal;
}

export interface BlenderDiagnosis {
  blender: BlenderFacts;
  backends: { cycles: Record<string, BackendResult>; eevee: EeveeResult };
}

function backendResult(
  status: BackendStatus,
  devices: string[] = [],
  error: string | null = null,
  ms: number | null = null,
): BackendResult {
  return { status, devices, ms, error };
}

function probeRecord(text: string): Record<string, any> | null {
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.startsWith('REEL_PROBE ')) continue;
    try {
      return JSON.parse(line.slice('REEL_PROBE '.length)) as Record<string, any>;
    } catch {
      // Ignore malformed probe lines and continue looking for a valid record.
    }
  }
  return null;
}

function failureMessage(result: any): string {
  if (result.aborted) return 'cancelled';
  if (result.timedOut) return 'probe timeout';
  const message = result.stderr || result.stdout || result.spawnError?.message || 'probe failed';
  return String(message).trim().slice(-300);
}

function skippedBackends(): Record<string, BackendResult> {
  return Object.fromEntries(BACKENDS.map(name => [name, backendResult('skipped')]));
}

function result(
  blender: BlenderFacts,
  cycles: Record<string, BackendResult>,
  eevee: EeveeResult,
): BlenderDiagnosis {
  return { blender, backends: { cycles, eevee } };
}

/**
 * Probe Blender version, Cycles backends, and exploratory Eevee support.
 * An abort during verification marks the active backend failed as cancelled and stops probing.
 */
export async function diagnoseBlender(
  cfg: AgentConfig,
  opts: DiagnoseBlenderOptions,
): Promise<BlenderDiagnosis> {
  const located = locateBlender(cfg, opts);
  const eevee: EeveeResult = {
    exploratory: true,
    status: 'skipped',
    glRenderer: null,
    software: null,
    ms: null,
    error: null,
  };
  const missing: BlenderFacts = {
    status: 'missing',
    path: null,
    version: null,
    hash: null,
    python: null,
    requires: cfg.blender.requires,
  };
  if (!located) return result(missing, skippedBackends(), eevee);

  const run = opts.runProcess ?? defaultRunProcess;
  const extraEnv = blenderEnv(opts.repoRoot, opts.platform as NodeJS.Platform);
  const commonOptions = {
    cwd: opts.repoRoot,
    signal: opts.signal,
    extraEnv,
  };
  const versionRun = await run(located.path, ['--version'], {
    ...commonOptions,
    timeoutMs: cfg.verify.listTimeoutSec * 1000,
  });
  const versionMatch = /Blender\s+(\d+\.\d+(?:\.\d+)?)/.exec(versionRun.stdout);
  const hash = /build hash:\s*(\S+)/i.exec(versionRun.stdout)?.[1] ?? null;
  const version = versionMatch?.[1] ?? null;
  const parsedVersion = parseVersion(versionRun.stdout);
  const blender: BlenderFacts = {
    status: !versionRun.ok || !parsedVersion
      ? 'unknown'
      : satisfies(parsedVersion, cfg.blender.requires) ? 'ok' : 'version-mismatch',
    path: located.path,
    version,
    hash,
    python: null,
    requires: cfg.blender.requires,
  };
  try {
    const stat = fs.statSync(located.path);
    blender.size = stat.size;
    blender.mtimeMs = stat.mtimeMs;
  } catch {
    // The executable may be injected in tests or mounted after version lookup.
  }

  const cycles = skippedBackends();
  if (!opts.verify || blender.status !== 'ok') {
    return result(blender, cycles, eevee);
  }

  const probeScript = path.join(opts.repoRoot, 'agent/blender/probe.py');
  const executable = (args: string[], timeoutMs: number) => run(located.path, [
    '-b', '--factory-startup', '-noaudio', '--python-exit-code', '3',
    '--python', probeScript, ...args,
  ], { ...commonOptions, timeoutMs });

  const list = await executable(['--', '--list'], cfg.verify.listTimeoutSec * 1000);
  const listData = list.ok ? probeRecord(list.stdout) : null;
  if (!listData || opts.signal?.aborted || list.aborted) {
    const message = opts.signal?.aborted || list.aborted ? 'cancelled' : failureMessage(list);
    for (const backend of BACKENDS) cycles[backend] = backendResult('failed', [], message);
    return result(blender, cycles, eevee);
  }

  blender.hash = listData.hash ?? hash;
  blender.python = listData.python ?? null;
  const listed = listData.cycles ?? {};
  for (const backend of BACKENDS) {
    cycles[backend] = backendResult(
      'unlisted',
      Array.isArray(listed[backend]) ? listed[backend] : [],
    );
  }

  const scratch = fs.mkdtempSync(path.join(opts.workDir, 'probe-'));
  try {
    for (const backend of BACKENDS) {
      const devices = cycles[backend]!.devices;
      if (backend !== 'CPU' && devices.length === 0) continue;

      const started = performance.now();
      const probe = await executable(
        ['--', '--verify-cycles', backend, '--out', scratch],
        cfg.verify.backendTimeoutSec * 1000,
      );
      const record = probeRecord(probe.stdout);
      const outputFile = path.join(scratch, `probe_${backend}.png`);
      const verified = probe.ok && record?.ok === true && fs.existsSync(outputFile);
      cycles[backend] = verified
        ? backendResult('verified', devices, null, record.ms ?? performance.now() - started)
        : backendResult('failed', devices, failureMessage(probe));

      if (opts.signal?.aborted || probe.aborted) {
        cycles[backend] = backendResult('failed', devices, 'cancelled');
        return result(blender, cycles, eevee);
      }
    }

    const started = performance.now();
    const eeveeProbe = await executable(
      ['--', '--verify-eevee', '--out', scratch],
      cfg.verify.eeveeTimeoutSec * 1000,
    );
    const eeveeData = probeRecord(eeveeProbe.stdout);
    const eeveeFile = path.join(scratch, 'probe_eevee.png');
    eevee.status = eeveeProbe.ok && eeveeData?.ok === true && fs.existsSync(eeveeFile)
      ? 'verified'
      : 'failed';
    eevee.ms = eeveeData?.ms ?? (eevee.status === 'verified' ? performance.now() - started : null);
    eevee.glRenderer = eeveeData?.glRenderer ?? null;
    eevee.software = typeof eeveeData?.glRenderer === 'string'
      ? /llvmpipe|swiftshader/i.test(eeveeData.glRenderer)
      : null;
    if (eevee.status === 'failed') eevee.error = failureMessage(eeveeProbe);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }

  return result(blender, cycles, eevee);
}
