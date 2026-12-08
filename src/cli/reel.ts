#!/usr/bin/env node
// reel CLI. Phase 0 implements `doctor` only; later phases add validate / prepare / run / preview / status.
// Exit codes: 0 ready (warnings allowed) · 1 a check failed · 2 usage or configuration error.
import { findConfigFile, loadConfig } from '../config/config.js';
import { formatDoctor, runDoctor } from '../doctor/doctor.js';
import { EngineError } from '../shared/errors.js';
import { ENGINE_VERSION } from '../shared/meta.js';

const USAGE = `reel ${ENGINE_VERSION}

usage:
  reel doctor [--json] [--config <engine.config.json>]   check Node, FFmpeg, ffprobe, Python, Lemo-Opuscar, Chromium, models
  reel --version
  reel --help

Exit codes: 0 ready · 1 a check failed · 2 usage/configuration error.`;

function takeFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function takeValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith('--')) throw new EngineError('USAGE', `${name} needs a value`);
  args.splice(i, 2);
  return v;
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  const json = takeFlag(args, '--json');
  if (takeFlag(args, '--version')) {
    process.stdout.write(json ? JSON.stringify({ version: ENGINE_VERSION }) + '\n' : `${ENGINE_VERSION}\n`);
    return 0;
  }
  if (takeFlag(args, '--help') || takeFlag(args, '-h') || args.length === 0) {
    process.stdout.write(USAGE + '\n');
    return 0;
  }
  const cmd = args.shift();
  switch (cmd) {
    case 'doctor': {
      const configArg = takeValue(args, '--config');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const file = findConfigFile(process.cwd(), configArg);
      const cfg = loadConfig(file);
      const report = await runDoctor(cfg, file);
      process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : formatDoctor(report) + '\n');
      return report.ok ? 0 : 1;
    }
    default:
      throw new EngineError('USAGE', `unknown command: ${cmd}`, 'only `doctor` exists in phase 0; see reel --help');
  }
}

main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  (e: unknown) => {
    const err = e instanceof EngineError ? e : new EngineError('USAGE', (e as Error)?.message ?? String(e));
    const json = process.argv.includes('--json');
    if (json) process.stdout.write(JSON.stringify({ ok: false, error: err.toJSON() }) + '\n');
    else process.stderr.write(`reel: ${err.message}${err.hint ? `\n  → ${err.hint}` : ''}\n`);
    process.exitCode = 2;
  },
);
