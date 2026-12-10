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
import { Coordinator } from './jobs/coordinator.js';
import { JobStore, type JobState } from './jobs/store.js';
import { Executor } from './exec/executor.js';
import { inspectPublication } from './exec/publish.js';
import { ENGINE_VERSION } from '../shared/meta.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const USAGE = `reel-agent ${ENGINE_VERSION}

usage:
  reel-agent doctor [--verify] [--json]       inspect hardware and Blender; --verify runs Cycles tests and saves capabilities.json
  reel-agent capabilities [--json]            show the saved report and whether its machine fingerprint is fresh
  reel-agent job validate <manifest> [--json] validate a PNG-sequence job manifest (validation never writes)
  reel-agent job submit <manifest> [--request-id <id>] [--json]
  reel-agent job list [--state <s>] [--json]
  reel-agent job status <id> [--events] [--json]
  reel-agent job cancel <id> [--json]
  reel-agent job run [--once] [<id>] --json
  reel-agent job resume <id> --json
  reel-agent artifacts verify <id> --json
  reel-agent coordinator status [--json]
  reel-agent coordinator recover [--dry-run] [--break-lock <instanceId>] [--json]
  reel-agent version                          print the agent version
  reel-agent help                             show this help

Home: REEL_AGENT_HOME overrides agent.local.json and agent.config.json; otherwise Windows uses %LOCALAPPDATA%\\ReelEngine\\Agent and Linux uses $XDG_DATA_HOME/reel-engine/agent or ~/.local/share/reel-engine/agent. Relative configured homes resolve from the repository root. doctor creates the home only with --verify; read-only job/coordinator commands never create it.
Exit codes: 0 success (including an idle run); 1 rejected/invalid/conflict/failed validation, render failure, cancellation, not-runnable job, or integrity failure; 2 usage or configuration error; 3 coordinator/job lock or execution lease busy (retry later); 130 interrupted job run (Ctrl-C/SIGTERM). A failed GPU backend does not change the doctor exit code. Jobs are not executed by 7.2 commands. 7.3 runs only Cycles CPU jobs using reference-orbit@1; GPU and Eevee jobs are refused and stay ready.`;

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
function agentServices(): { cfg: ReturnType<typeof loadAgentConfig>; home: string; store: JobStore; coordinator: Coordinator } {
  const cfg = loadAgentConfig({ repoRoot: REPO_ROOT });
  const home = resolveHome(cfg, process.env, REPO_ROOT);
  const store = new JobStore({ home, lockWaitMs: cfg.coordinator?.lockWaitMs ?? 5000 });
  return { cfg, home, store, coordinator: new Coordinator({ repoRoot: REPO_ROOT, home, config: cfg }) };
}
function printJson(value: unknown): void { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
function idRequired(args: Args, command: string): string {
  const id = args.shift();
  if (!id) throw new AgentError('USAGE', `${command} needs a job id`);
  return id;
}
async function jobCommand(args: Args): Promise<number> {
  const action = args.shift();
  if (action === 'validate') return validate(args);
  if (action === 'run') {
    const json = takeFlag(args, '--json');
    if (!json) throw new AgentError('USAGE', 'job run requires --json');
    takeFlag(args, '--once'); // 7.3 intentionally supports one job per invocation only.
    const id = args.shift(); rejectExtra(args);
    const { cfg, home } = agentServices();
    const controller = new AbortController();
    const onInterrupt = (): void => controller.abort();
    process.once('SIGINT', onInterrupt); process.once('SIGTERM', onInterrupt);
    let outcome;
    try { outcome = await new Executor({ repoRoot: REPO_ROOT, home, config: cfg }).runOnce({ ...(id ? { jobId: id } : {}), signal: controller.signal }); }
    finally { process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onInterrupt); }
    printJson(outcome);
    if (outcome.outcome === 'succeeded' || outcome.outcome === 'idle') return 0;
    if (outcome.outcome === 'interrupted') return 130;
    return 1;
  }
  if (action === 'resume') {
    const json = takeFlag(args, '--json'); if (!json) throw new AgentError('USAGE', 'job resume requires --json');
    const id = idRequired(args, 'job resume'); rejectExtra(args);
    const { coordinator } = agentServices();
    const resumed = await coordinator.resume(id) as { state: string; plan: { compatible: boolean; reusableFrames: number[]; publication: string } };
    printJson({ outcome: 'resumed', jobId: id, state: resumed.state, plan: resumed.plan });
    return 0;
  }
  if (!['submit', 'list', 'status', 'cancel'].includes(action ?? '')) throw new AgentError('USAGE', `unknown job command: ${action ?? ''}`, 'usage: see reel-agent help');
  const json = takeFlag(args, '--json');
  const services = agentServices();
  if (action === 'submit') {
    let requestId: string | null = null;
    const requestIndex = args.indexOf('--request-id');
    if (requestIndex >= 0) {
      args.splice(requestIndex, 1);
      requestId = args.splice(requestIndex, 1)[0] ?? null;
      if (!requestId) throw new AgentError('USAGE', 'job submit --request-id needs an id');
    }
    const manifest = args.shift();
    if (!manifest) throw new AgentError('USAGE', 'job submit needs a manifest file');
    rejectExtra(args);
    let text: string;
    try { text = fs.readFileSync(path.resolve(manifest), 'utf8'); }
    catch (cause) { throw new AgentError('MANIFEST_INVALID', `cannot read manifest: ${(cause as Error).message}`); }
    const result = await services.coordinator.submit(text, { source: 'local-cli', requestId });
    const issues = result.issues ?? [];
    if (json) printJson({ outcome: result.outcome, job: result.job, issues });
    else {
      process.stdout.write(`${result.outcome} ${result.job.id} (${result.job.state})\n`);
      if (issues.length) process.stdout.write(`${issues.map(formatIssue).join('\n')}\n`);
    }
    return result.job.state === 'failed' ? 1 : 0;
  }
  if (action === 'list') {
    let state: string | null = null;
    const stateIndex = args.indexOf('--state');
    if (stateIndex >= 0) { args.splice(stateIndex, 1); state = args.splice(stateIndex, 1)[0] ?? null; if (!state) throw new AgentError('USAGE', 'job list --state needs a state'); }
    rejectExtra(args);
    const listed = await services.store.list();
    const jobs = (state ? listed.states.filter(job => job.state === state) : listed.states).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    if (json) printJson({ jobs, findings: listed.findings });
    else { for (const job of jobs) process.stdout.write(`${job.id} ${job.state} revision ${job.revision}\n`); for (const finding of listed.findings) process.stdout.write(`finding ${finding.code} ${finding.id}: ${finding.detail}\n`); }
    return listed.findings.length ? 1 : 0;
  }
  if (action === 'status') {
    const events = takeFlag(args, '--events'); const id = idRequired(args, 'job status'); rejectExtra(args);
    const view = await services.store.read(id);
    const state = view.state as JobState;
    const dir = path.join(services.home, 'jobs', id);
    let progress: unknown;
    const progressFile = state.execution ? path.join(dir, 'work', `attempt-${state.execution.attempt}`, 'progress.json') : '';
    if (progressFile && fs.existsSync(progressFile)) {
      try { progress = JSON.parse(fs.readFileSync(progressFile, 'utf8')); } catch { /* progress is informational only */ }
    }
    let resultSummary: unknown;
    let attempt: unknown;
    if (state.state === 'succeeded' && state.execution) {
      const attemptFile = path.join(dir, 'logs', `attempt-${state.execution.attempt}.json`);
      if (fs.existsSync(attemptFile)) {
        try { attempt = JSON.parse(fs.readFileSync(attemptFile, 'utf8')); } catch { /* keep status readable if a log is damaged */ }
      }
      const artifactsFile = path.join(dir, 'artifacts', 'result', 'artifacts.json');
      if (fs.existsSync(artifactsFile)) {
        try {
          const artifacts = JSON.parse(fs.readFileSync(artifactsFile, 'utf8'));
          resultSummary = { executionId: artifacts.executionId, frames: artifacts.frames?.length ?? 0, artifactsSha256: state.execution.artifactsSha256 };
        } catch { /* artifacts verify reports publication corruption */ }
      }
    }
    if (json) printJson({ record: view.record, state: view.state, ...(progress ? { progress } : {}), ...(resultSummary ? { result: resultSummary, attempt } : {}), ...(events ? { events: view.events } : {}), consistency: view.consistency, findings: view.findings });
    else {
      process.stdout.write(`Job: ${state.id}\nState: ${state.state}\nRevision: ${state.revision}\nCreated: ${state.createdAt}\nUpdated: ${state.updatedAt}\n`);
      if (state.claim) process.stdout.write(`Claim: ${JSON.stringify(state.claim)}\n`);
      if (state.error) process.stdout.write(`Error: ${state.error.code}: ${state.error.message}\n`);
      if (progress) process.stdout.write(`Progress: ${JSON.stringify(progress)}\n`);
      if (resultSummary) process.stdout.write(`Result: ${JSON.stringify(resultSummary)}\nAttempt: ${JSON.stringify(attempt)}\n`);
      process.stdout.write(`Consistency: ${view.consistency}\n`);
      for (const finding of view.findings) process.stdout.write(`Finding: ${finding.code}: ${finding.detail}\n`);
      if (events) for (const event of view.events) process.stdout.write(`Event ${event.seq}: ${event.from ?? '-'} → ${event.to} (${event.op})\n`);
    }
    return view.findings.some(finding => finding.code === 'INTEGRITY_FAILED') ? 1 : 0;
  }
  const id = idRequired(args, 'job cancel'); rejectExtra(args);
  const state = await services.coordinator.cancel(id);
  if (json) printJson({ job: state }); else process.stdout.write(`cancelled ${state.id} (${state.state})\n`);
  return 0;
}
async function artifactsCommand(args: Args): Promise<number> {
  const action = args.shift(); const json = takeFlag(args, '--json');
  if (action !== 'verify') throw new AgentError('USAGE', `unknown artifacts command: ${action ?? ''}`, 'usage: reel-agent artifacts verify <id> --json');
  if (!json) throw new AgentError('USAGE', 'artifacts verify requires --json');
  const id = idRequired(args, 'artifacts verify'); rejectExtra(args);
  const services = agentServices(); const view = await services.store.read(id); const state = view.state as JobState;
  let inspection: ReturnType<typeof inspectPublication> = { status: 'none' };
  if (state.execution) inspection = inspectPublication(path.join(services.home, 'jobs', id), state.execution.executionId);
  if (inspection.status === 'published' && state.state !== 'succeeded') inspection = { status: 'none', detail: 'job state is not succeeded' };
  const document = { jobId: id, status: inspection.status, ...(inspection.detail ? { detail: inspection.detail } : {}), ...(inspection.artifactsSha256 ? { artifactsSha256: inspection.artifactsSha256 } : {}) };
  printJson(document);
  return inspection.status === 'published' ? 0 : 1;
}
async function coordinatorCommand(args: Args): Promise<number> {
  const action = args.shift(); const json = takeFlag(args, '--json');
  if (action !== 'status' && action !== 'recover') throw new AgentError('USAGE', `unknown coordinator command: ${action ?? ''}`, 'usage: see reel-agent help');
  const services = agentServices();
  if (action === 'status') {
    rejectExtra(args);
    const document = await services.coordinator.status() as any;
    if (json) printJson(document); else process.stdout.write(`Coordinator: ${document.contract}\nHome: ${document.home}\nLock: ${document.lock.state}\nQueue: ${document.queue.status}\n`);
    return 0;
  }
  const dryRun = takeFlag(args, '--dry-run');
  let breakLock: string | undefined;
  const breakIndex = args.indexOf('--break-lock');
  if (breakIndex >= 0) { args.splice(breakIndex, 1); breakLock = args.splice(breakIndex, 1)[0]; if (!breakLock) throw new AgentError('USAGE', 'coordinator recover --break-lock needs an instance id'); }
  rejectExtra(args);
  const actions = await services.coordinator.recover({ dryRun, ...(breakLock ? { breakLock } : {}) });
  if (json) printJson({ dryRun, actions }); else for (const item of actions) process.stdout.write(`${item.code}${item.jobId ? ` ${item.jobId}` : ''}: ${item.action ?? 'no action'} — ${item.detail}\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  if (takeFlag(args, '--help') || takeFlag(args, '-h') || args.length === 0) { rejectExtra(args); process.stdout.write(`${USAGE}\n`); return 0; }
  const command = args.shift();
  if (command === 'help') { rejectExtra(args); process.stdout.write(`${USAGE}\n`); return 0; }
  if (command === 'version') { rejectExtra(args); process.stdout.write(`reel-agent ${ENGINE_VERSION}\n`); return 0; }
  if (command === 'doctor') return doctor(args);
  if (command === 'capabilities') return capabilities(args);
  if (command === 'job') return jobCommand(args);
  if (command === 'artifacts') return artifactsCommand(args);
  if (command === 'coordinator') return coordinatorCommand(args);
  throw new AgentError('USAGE', `unknown command: ${command ?? ''}`, 'usage: see reel-agent help');
}
const commandArgs = process.argv.slice(2);
const jsonErrorCommand = commandArgs.includes('--json') && ((commandArgs[0] === 'job' && commandArgs[1] !== 'validate') || commandArgs[0] === 'coordinator' || commandArgs[0] === 'artifacts');
main(commandArgs).then(code => { process.exitCode = code; }, (error: unknown) => {
  const agentError = error instanceof AgentError ? error : new AgentError('USAGE', (error as Error)?.message ?? String(error));
  if (jsonErrorCommand) printJson({ ok: false, error: { code: agentError.code, message: agentError.message } });
  else process.stderr.write(`reel-agent: ${agentError.message}${agentError.hint ? `\n  → ${agentError.hint}` : ''}\n`);
  process.exitCode = agentError.code === 'COORDINATOR_LOCKED' || agentError.code === 'JOB_LOCKED' || agentError.code === 'LEASE_HELD' ? 3 : agentError.code === 'USAGE' || agentError.code.startsWith('CONFIG_') ? 2 : 1;
});
