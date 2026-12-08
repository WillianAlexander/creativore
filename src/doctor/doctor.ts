// `reel doctor`: runs every environment check and builds one report (JSON or a human table).
import os from 'node:os';
import type { EngineConfig } from '../config/config.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { runAllChecks, type CheckResult, type CheckStatus } from './checks.js';

export interface DoctorReport {
  engine: { name: 'reel-engine'; version: string };
  ok: boolean;
  generatedAt: string;
  platform: { os: NodeJS.Platform; arch: string; release: string; wsl: boolean };
  config: { file: string; sources: string[] };
  summary: Record<CheckStatus, number>;
  checks: CheckResult[];
}

function isWsl(): boolean {
  return process.platform === 'linux' && (/microsoft/i.test(os.release()) || Boolean(process.env.WSL_DISTRO_NAME));
}

export async function runDoctor(cfg: EngineConfig, configFile: string): Promise<DoctorReport> {
  const checks = await runAllChecks(cfg);
  const summary: Record<CheckStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status]++;
  return {
    engine: { name: 'reel-engine', version: ENGINE_VERSION },
    ok: summary.fail === 0,
    generatedAt: new Date().toISOString(),
    platform: { os: process.platform, arch: process.arch, release: os.release(), wsl: isWsl() },
    config: { file: configFile, sources: cfg.sources },
    summary,
    checks,
  };
}

const MARK: Record<CheckStatus, string> = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

export function formatDoctor(r: DoctorReport): string {
  const lines = [`reel-engine ${r.engine.version} doctor · ${r.platform.os}${r.platform.wsl ? ' (WSL)' : ''} ${r.platform.arch}`, ''];
  for (const c of r.checks) {
    lines.push(`${MARK[c.status]}  ${c.title.padEnd(40)} ${c.detail}`);
    if (c.path) lines.push(`      ${''.padEnd(40)} ${c.path}`);
    if (c.hint && c.status !== 'ok') lines.push(`      ${''.padEnd(40)} → ${c.hint}`);
  }
  lines.push('', `${r.summary.ok} ok · ${r.summary.warn} warn · ${r.summary.fail} fail · ${r.summary.skip} skip → ${r.ok ? 'READY' : 'NOT READY'}`);
  return lines.join('\n');
}
