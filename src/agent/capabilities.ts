import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../contracts/registry.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import type { BlenderFacts } from './blender/diagnose.js';
import type { HardwareFacts } from './hardware/detect.js';

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    const entries = Object.keys(object).sort().map(key =>
      `${JSON.stringify(key)}:${canonical(object[key])}`,
    );
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Return stable machine facts used to decide whether a cached report is fresh. */
export function fingerprintParts(
  hw: HardwareFacts,
  blender: BlenderFacts,
): Record<string, unknown> {
  const gpus = hw.gpus.items.map(gpu => ({
    vendor: gpu.vendor,
    vendorId: gpu.vendorId,
    deviceId: gpu.deviceId,
    name: gpu.name,
    driver: gpu.driver,
  })).sort((left, right) => canonical(left).localeCompare(canonical(right)));

  return {
    blender: {
      path: blender.path,
      size: blender.size ?? null,
      mtimeMs: blender.mtimeMs ?? null,
      version: blender.version,
      hash: blender.hash,
    },
    host: {
      platform: hw.host.platform,
      arch: hw.host.arch,
      release: hw.host.release,
      wsl: hw.host.wsl,
      container: hw.host.container,
    },
    cpu: {
      model: hw.cpu.model,
      logical: hw.cpu.logical,
      cgroupCpus: hw.cpu.cgroupCpus,
    },
    memory: {
      totalMb: hw.memory.totalMb,
      cgroupLimitMb: hw.memory.cgroupLimitMb,
    },
    gpus,
  };
}

/** Hash the canonical JSON representation of the stable capability facts. */
export function fingerprint(hw: HardwareFacts, blender: BlenderFacts): string {
  const parts = fingerprintParts(hw, blender);
  return crypto.createHash('sha256').update(canonical(parts)).digest('hex');
}

/** Assemble and validate a public agent capabilities document. */
export function buildCapabilities(
  hw: HardwareFacts,
  blender: BlenderFacts,
  cycles: Record<string, any>,
  eevee: any,
): any {
  const gpuVerified = Object.entries(cycles)
    .filter(([name, backend]) => name !== 'CPU' && backend.status === 'verified')
    .map(([name]) => name);
  const usable = cycles.CPU?.status === 'verified';
  const notes: string[] = [];

  if (hw.gpus.items.length > 0 && gpuVerified.length === 0) {
    const names = hw.gpus.items.map(gpu => gpu.name).filter(Boolean).join(', ');
    notes.push(`GPU detected (${names}) but no Cycles backend verified it`);
  }
  for (const [name, backend] of Object.entries(cycles)) {
    if (backend.status === 'failed') {
      notes.push(`${name} verification failed: ${backend.error ?? 'unknown error'}`);
    }
  }

  const parts = fingerprintParts(hw, blender);
  const document = {
    contract: 'reel.agentcapabilities/v1',
    agent: { version: ENGINE_VERSION },
    generatedAt: new Date().toISOString(),
    verifiedAt: Object.values(cycles).some(backend => backend.status === 'verified')
      ? new Date().toISOString()
      : null,
    fingerprint: crypto.createHash('sha256').update(canonical(parts)).digest('hex'),
    fingerprintParts: parts,
    ...hw,
    blender: {
      status: blender.status,
      path: blender.path,
      version: blender.version,
      hash: blender.hash,
      python: blender.python ?? null,
      requires: blender.requires,
    },
    backends: { cycles, eevee },
    verdict: { usable, gpuVerified, notes },
  };
  const validation = validateDocument(document, 'agentcapabilities', 'capabilities');
  if (!validation.ok) {
    const messages = validation.issues.map(issue => issue.message).join('; ');
    throw new Error(`invalid capabilities document: ${messages}`);
  }
  return document;
}

/** Atomically replace the saved capability report. */
export function saveCapabilities(home: string, document: unknown): void {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, 'capabilities.json');
  const temporary = path.join(
    home,
    `.capabilities-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    fs.writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // The rename already removed the temporary file.
    }
  }
}

/** Load a schema-valid report and indicate whether its fingerprint still matches. */
export function loadCachedCapabilities(
  home: string,
  currentFingerprint: string,
): { doc: any; fresh: boolean } | null {
  try {
    const file = path.join(home, 'capabilities.json');
    const document = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!validateDocument(document, 'agentcapabilities', file).ok) return null;
    return { doc: document, fresh: document.fingerprint === currentFingerprint };
  } catch {
    return null;
  }
}
