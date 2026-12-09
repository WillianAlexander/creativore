import fs from 'node:fs';
import path from 'node:path';
import { loadCachedCapabilities } from '../capabilities.js';
import type { AgentConfig } from '../config.js';
import { templateStatus } from '../templates.js';

export interface BackendOptions {
  manifest: Record<string, any>;
  home: string;
  currentFingerprint: string;
  config: AgentConfig;
  repoRoot: string;
}

export type BackendCheck =
  | { ok: true; backend: 'CPU'; blender: { version: string; hash: string } }
  | { ok: false; code: 'BACKEND_UNSUPPORTED_BY_TEMPLATE' | 'BACKEND_UNAVAILABLE'; reason: string };

export function checkBackend(options: BackendOptions): BackendCheck {
  const blender = options.manifest.ext?.blender;
  if (blender?.engine === 'eevee' || blender?.device === 'verified-gpu') {
    return { ok: false, code: 'BACKEND_UNSUPPORTED_BY_TEMPLATE', reason: '7.3 supports Cycles CPU only' };
  }
  const cached = loadCachedCapabilities(options.home, options.currentFingerprint);
  if (!cached || !cached.fresh) {
    return { ok: false, code: 'BACKEND_UNAVAILABLE', reason: 'fresh verified Cycles CPU capabilities are unavailable' };
  }
  if (cached.doc.backends?.cycles?.CPU?.status !== 'verified') {
    return { ok: false, code: 'BACKEND_UNAVAILABLE', reason: 'Cycles CPU is not verified' };
  }
  const template = options.manifest.scene;
  const status = templateStatus(template.template, template.version, options.repoRoot);
  if (status.status !== 'available') {
    return { ok: false, code: 'BACKEND_UNAVAILABLE', reason: status.detail };
  }
  if (!fs.existsSync(path.join(options.home, 'capabilities.json'))) {
    return { ok: false, code: 'BACKEND_UNAVAILABLE', reason: 'capabilities report is missing' };
  }
  return {
    ok: true,
    backend: 'CPU',
    blender: { version: cached.doc.blender.version, hash: cached.doc.blender.hash },
  };
}
