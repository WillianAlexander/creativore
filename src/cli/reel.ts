#!/usr/bin/env node
// reel CLI. Phase 0 implements `doctor` only; later phases add validate / prepare / run / preview / status.
// Exit codes: 0 ready (warnings allowed) · 1 a check failed · 2 usage or configuration error.
import path from 'node:path';
import { findConfigFile, loadConfig } from '../config/config.js';
import { formatValidation } from '../contracts/format.js';
import { validateProject } from '../contracts/validate.js';
import { formatDoctor, runDoctor } from '../doctor/doctor.js';
import { EngineError } from '../shared/errors.js';
import { ENGINE_VERSION } from '../shared/meta.js';

const USAGE = `reel ${ENGINE_VERSION}

usage:
  reel doctor [--json] [--config <engine.config.json>]   check Node, FFmpeg, ffprobe, Python, Lemo-Opuscar, Chromium, models
  reel validate <project-dir|project-id> [--json] [--templates <dir>] [--config <file>]
                                                         validate project.json + scenes.json and every cross-reference
  reel --version
  reel --help

Exit codes: 0 ready / valid · 1 a check failed / invalid project · 2 usage/configuration error.`;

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
    case 'validate': {
      const configArg = takeValue(args, '--config');
      const templatesArg = takeValue(args, '--templates');
      const target = args.shift();
      if (!target) throw new EngineError('USAGE', 'validate needs a project folder or id');
      if (args.length) throw new EngineError('USAGE', `unexpected argument: ${args[0]}`);
      const file = findConfigFile(process.cwd(), configArg);
      const cfg = loadConfig(file);
      // a bare id (no path separator) refers to <paths.projects>/<id>
      const dir = /[\\/]/.test(target) || target === '.' ? path.resolve(target) : path.join(cfg.paths.projects, target);
      const report = await validateProject(dir, {
        templatesDir: templatesArg ? path.resolve(templatesArg) : cfg.paths.templates,
        themesDir: cfg.paths.themes,
        preferCanvas2d: cfg.render.preferCanvas2d,
      });
      process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : formatValidation(report) + '\n');
      return report.ok ? 0 : 1;
    }
    default:
      throw new EngineError('USAGE', `unknown command: ${cmd}`, 'available: doctor, validate; see reel --help');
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
