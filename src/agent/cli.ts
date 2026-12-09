#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { diagnoseBlender } from './blender/diagnose.js';
import { buildCapabilities, fingerprint, loadCachedCapabilities, saveCapabilities } from './capabilities.js';
import { loadAgentConfig } from './config.js';
import { AgentError } from './errors.js';
import { detectHardware } from './hardware/detect.js';
import { resolveHome } from './paths.js';
import { validateJob } from './jobs/validate.js';
import { ENGINE_VERSION } from '../shared/meta.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const USAGE = `reel-agent ${ENGINE_VERSION}

usage:
  reel-agent doctor [--verify] [--json]       inspect hardware and Blender; --verify runs Cycles tests and saves capabilities.json
  reel-agent capabilities [--json]            show the saved report and whether its machine fingerprint is fresh
  reel-agent job validate <manifest> [--json] validate a PNG-sequence job manifest (validation never writes)
  reel-agent version                          print the agent version
  reel-agent help                             show this help

Home: REEL_AGENT_HOME overrides agent.local.json and agent.config.json; otherwise Windows uses %LOCALAPPDATA%\\ReelEngine\\Agent and Linux uses $XDG_DATA_HOME/reel-engine/agent or ~/.local/share/reel-engine/agent. Relative configured homes resolve from the repository root. doctor creates the home only with --verify; job validate never creates it.
Exit codes: 0 usable/valid (doctor without --verify and without fresh verification exits 0 when Blender is ok, with a “not verified” note); 1 diagnosis failed, report missing, or job invalid; 2 usage or configuration error. A failed GPU backend does not change the doctor exit code.`;

type Args = string[];
function takeFlag(args: Args, name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}
function rejectExtra(args: Args): void {
  if (args.length) throw new AgentError('USAGE', `unexpected argument: ${args[0]}`);
}
function issue(code: string, file: string, message: string): any {
  return { severity: 'error', code, file, pointer: '', message };
}
function backendSummary(document: any, name: string): string {
  const result = document.backends.cycles[name];
  if (!result) return `${name}: skipped`;
  if (result.status === 'verified') return `${name}: verified ${result.ms ?? '?'}ms`;
  if (result.status === 'failed') return `${name}: failed: ${result.error ?? 'unknown error'}`;
  return `${name}: ${result.status}`;
}
function formatDoctor(document: any): string {
  const lines = [
    `Host: ${document.host.platform ?? 'unknown'} ${document.host.arch ?? ''} ${document.host.release ?? ''}`.trim(),
    `CPU: ${document.cpu.model ?? 'unknown'} (${document.cpu.logical ?? 'unknown'} logical${document.cpu.cgroupCpus === null ? '' : `, cgroup ${document.cpu.cgroupCpus}`})`,
    `Memory: ${document.memory.totalMb === null ? 'unknown' : `${Math.round(document.memory.totalMb)} MB total, ${Math.round(document.memory.freeMb ?? 0)} MB free`}`,
    `Disk: ${document.disk.freeMb === null ? 'unknown' : `${Math.round(document.disk.freeMb)} MB free`} (${document.disk.path ?? 'unknown path'})`,
  ];
  const gpuVerified = document.verdict.gpuVerified.length > 0;
  if (document.gpus.items.length) for (const gpu of document.gpus.items) lines.push(`GPU: ${gpu.name} — detected${gpuVerified ? '' : ', not verified'}`);
  else lines.push(`GPUs: ${document.gpus.status === 'unknown' ? 'unknown' : 'none detected'}`);
  lines.push(`Blender: ${document.blender.status}${document.blender.version ? ` ${document.blender.version}` : ''}${document.blender.path ? ` (${document.blender.path})` : ''}`);
  for (const name of ['CPU', 'CUDA', 'OPTIX', 'HIP', 'ONEAPI', 'METAL']) lines.push(backendSummary(document, name));
  const eevee = document.backends.eevee;
  lines.push(`Eevee (exploratory): ${eevee.status}${eevee.error ? `: ${eevee.error}` : ''}`);
  lines.push(`usable: ${document.verdict.usable ? 'yes (Cycles CPU verified)' : 'no (Cycles CPU not verified)'}`);
  for (const note of document.verdict.notes) lines.push(`note: ${note}`);
  return lines.join('\n');
}
async function currentReport(verify: boolean, home: string, env: NodeJS.ProcessEnv): Promise<{ document: any; cache: any }> {
  const cfg = loadAgentConfig({ repoRoot: REPO_ROOT, env });
  const hardware = await detectHardware({ homeForDisk: home, env });
  const diagnosis = await diagnoseBlender(cfg, { repoRoot: REPO_ROOT, env, platform: process.platform, verify, workDir: osTmpDir() });
  if (env.REEL_AGENT_BLENDER && !fs.existsSync(env.REEL_AGENT_BLENDER)) {
    diagnosis.blender.status = 'missing';
    diagnosis.blender.path = env.REEL_AGENT_BLENDER;
  }
  const currentFingerprint = fingerprint(hardware, diagnosis.blender);
  const cached = loadCachedCapabilities(home, currentFingerprint);
  const reusable = !verify && cached?.fresh ? cached.doc : null;
  const cycles = reusable?.backends.cycles ?? diagnosis.backends.cycles;
  const eevee = reusable?.backends.eevee ?? diagnosis.backends.eevee;
  const document = buildCapabilities(hardware, diagnosis.blender, cycles, eevee);
  if (reusable) document.verifiedAt = reusable.verifiedAt;
  if (!verify && !reusable) document.verdict.notes.push('Cycles backend not verified; run doctor --verify');
  return { document, cache: reusable ? { ...cached, currentFingerprint } : { doc: cached?.doc ?? null, fresh: false, currentFingerprint } };
}
function osTmpDir(): string { return os.tmpdir(); }
function formatIssue(issueValue: any): string { return `${issueValue.code} ${issueValue.pointer || '/'} ${issueValue.message}`; }

async function doctor(args: Args): Promise<number> {
  const verify = takeFlag(args, '--verify'); const json = takeFlag(args, '--json'); rejectExtra(args);
  const cfg = loadAgentConfig({ repoRoot: REPO_ROOT });
  const home = resolveHome(cfg, process.env, REPO_ROOT);
  const { document, cache } = await currentReport(verify, home, process.env);
  if (verify) saveCapabilities(home, document);
  if (json) process.stdout.write(`${JSON.stringify(document, null, 2)}\n`);
  else {
    const output = formatDoctor(document);
    process.stdout.write(`${output}${cache.doc?.verifiedAt && !verify ? `\ncached, verified at ${cache.doc.verifiedAt}` : ''}\n`);
  }
  if (document.blender.status !== 'ok') return 1;
  if (verify || cache.fresh) return document.backends.cycles.CPU?.status === 'verified' ? 0 : 1;
  return 0;
}
async function capabilities(args: Args): Promise<number> {
  const json = takeFlag(args, '--json'); rejectExtra(args);
  const cfg = loadAgentConfig({ repoRoot: REPO_ROOT }); const home = resolveHome(cfg, process.env, REPO_ROOT);
  const hardware = await detectHardware({ homeForDisk: home });
  const diagnosis = await diagnoseBlender(cfg, { repoRoot: REPO_ROOT, platform: process.platform, verify: false, workDir: osTmpDir() });
  const currentFingerprint = fingerprint(hardware, diagnosis.blender);
  const cached = loadCachedCapabilities(home, currentFingerprint);
  if (!cached) { process.stdout.write('No stored capabilities report. Run reel-agent doctor --verify.\n'); return 1; }
  if (json) process.stdout.write(`${JSON.stringify({ report: cached.doc, fresh: cached.fresh }, null, 2)}\n`);
  else process.stdout.write(`${formatDoctor(cached.doc)}\nFingerprint: ${cached.fresh ? 'fresh' : 'stale'}\n`);
  return 0;
}
async function validate(args: Args): Promise<number> {
  const json = takeFlag(args, '--json'); const manifest = args.shift();
  if (!manifest) throw new AgentError('USAGE', 'job validate needs a manifest file');
  rejectExtra(args);
  const file = path.resolve(manifest); let document: unknown; let issues: any[];
  try { document = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    const message = (error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'EACCES'
      ? `cannot read manifest: ${(error as Error).message}` : `manifest is not valid JSON: ${(error as Error).message}`;
    issues = [issue('JOB_INVALID', file, message)];
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, issues }, null, 2)}\n`);
    else process.stdout.write(`${issues.map(formatIssue).join('\n')}\n`);
    return 1;
  }
  const cfg = loadAgentConfig({ repoRoot: REPO_ROOT });
  const result = validateJob(document, cfg, REPO_ROOT, file); issues = result.issues;
  if (json) process.stdout.write(`${JSON.stringify({ ok: result.ok, issues }, null, 2)}\n`);
  else if (result.ok) process.stdout.write('Job manifest valid.\n');
  else process.stdout.write(`${issues.map(formatIssue).join('\n')}\n`);
  return result.ok ? 0 : 1;
}
async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  if (takeFlag(args, '--help') || takeFlag(args, '-h') || args.length === 0) { rejectExtra(args); process.stdout.write(`${USAGE}\n`); return 0; }
  const command = args.shift();
  if (command === 'help') { rejectExtra(args); process.stdout.write(`${USAGE}\n`); return 0; }
  if (command === 'version') { rejectExtra(args); process.stdout.write(`reel-agent ${ENGINE_VERSION}\n`); return 0; }
  if (command === 'doctor') return doctor(args);
  if (command === 'capabilities') return capabilities(args);
  if (command === 'job') {
    if (args.shift() !== 'validate') throw new AgentError('USAGE', 'expected: job validate <manifest> [--json]');
    return validate(args);
  }
  throw new AgentError('USAGE', `unknown command: ${command ?? ''}`, 'usage: see reel-agent help');
}
main(process.argv.slice(2)).then(code => { process.exitCode = code; }, (error: unknown) => {
  const agentError = error instanceof AgentError ? error : new AgentError('USAGE', (error as Error)?.message ?? String(error));
  process.stderr.write(`reel-agent: ${agentError.message}${agentError.hint ? `\n  → ${agentError.hint}` : ''}\n`);
  process.exitCode = agentError.code === 'USAGE' ? 2 : 2;
});
