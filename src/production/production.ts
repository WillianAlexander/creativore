// Production entry points: prepare (validate → voice → stage, then prepare.lock.json), run (render, audio, mux, qc,
// finalize — refuses when prepared data changed), produce (both), status and the final report. No LLM anywhere.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { EngineError } from '../shared/errors.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { projectDirFor } from '../stage/stage-project.js';
import { Orchestrator, type ProductionState, type RunResult, type StageStatus } from './orchestrator.js';
import { buildStages, type ProductionPaths } from './stages.js';

export const PREPARE_STAGES = ['validate', 'voice', 'stage'];
export const RUN_STAGES = ['render', 'audio', 'mux', 'qc', 'finalize'];

export interface PrepareLock {
  contract: 'reel.preparelock/v1';
  project: string;
  engine: string;
  stages: Record<string, { identity: string; outputHash: string }>;
}

export interface ProductionReport {
  contract: 'reel.productionreport/v1';
  project: string;
  engine: string;
  complete: boolean;
  stages: Array<{ id: string; status: StageStatus; reason: string | null; ms: number | null; cached: boolean; outputs: number; error?: { code: string; message: string } }>;
  totals: { ms: number; ran: string[]; reused: string[] };
  outputs: Array<{ path: string; sha256: string; bytes: number }>;
  qc: { ok: boolean; summary: unknown } | null;
}

export interface ProductionHandle {
  orch: Orchestrator;
  paths: ProductionPaths;
  projectId: string;
}

export function open(cfg: EngineConfig, target: string): ProductionHandle {
  const dir = projectDirFor(cfg, target);
  if (!fs.existsSync(path.join(dir, 'project.json'))) throw new EngineError('USAGE', `no project.json in ${dir}`);
  const { stages, paths, project } = buildStages(cfg, dir);
  const orch = new Orchestrator({ project: project.id, stateDir: paths.production, root: cfg.paths.build, stages });
  return { orch, paths, projectId: project.id };
}

function lockFile(h: ProductionHandle): string {
  return path.join(h.paths.production, 'prepare.lock.json');
}

export async function prepare(cfg: EngineConfig, target: string, o: { force?: 'all' | string[]; signal?: AbortSignal } = {}): Promise<{ handle: ProductionHandle; result: RunResult }> {
  const h = open(cfg, target);
  const force = o.force === 'all' ? PREPARE_STAGES : o.force;
  const result = await h.orch.run({ targets: ['stage'], ...(force ? { force } : {}), ...(o.signal ? { signal: o.signal } : {}) });
  if (result.ok) {
    const st = h.orch.state().stages;
    const lock: PrepareLock = {
      contract: 'reel.preparelock/v1', project: h.projectId, engine: ENGINE_VERSION,
      stages: Object.fromEntries(PREPARE_STAGES.map(id => [id, { identity: st[id]!.identity, outputHash: st[id]!.outputHash }])),
    };
    fs.writeFileSync(lockFile(h), JSON.stringify(lock, null, 2) + '\n');
  }
  return { handle: h, result };
}

export async function run(cfg: EngineConfig, target: string, o: { only?: string; force?: 'all' | string[]; signal?: AbortSignal } = {}): Promise<{ handle: ProductionHandle; result: RunResult }> {
  const h = open(cfg, target);
  if (o.only && PREPARE_STAGES.includes(o.only)) throw new EngineError('USAGE', `"${o.only}" belongs to prepare; use reel prepare`);
  let lock: PrepareLock;
  try {
    lock = JSON.parse(fs.readFileSync(lockFile(h), 'utf8')) as PrepareLock;
  } catch {
    throw new EngineError('PREPARE_STALE', `project "${h.projectId}" is not prepared (no prepare.lock.json)`, `run reel prepare ${h.projectId}`);
  }
  const st = h.orch.state().stages;
  const drift = PREPARE_STAGES.filter(id => lock.stages[id]?.outputHash !== st[id]?.outputHash || lock.stages[id]?.identity !== st[id]?.identity);
  if (drift.length) throw new EngineError('PREPARE_STALE', `prepared stages changed after prepare.lock.json: ${drift.join(', ')}`, 'run reel prepare again');
  const force = o.force === 'all' ? RUN_STAGES : o.force;
  const result = await h.orch.run({
    targets: ['finalize'], frozen: PREPARE_STAGES,
    ...(o.only ? { only: o.only } : {}), ...(force ? { force } : {}), ...(o.signal ? { signal: o.signal } : {}),
  });
  writeReport(h);
  return { handle: h, result };
}

export async function produce(cfg: EngineConfig, target: string, o: { force?: 'all' | string[]; signal?: AbortSignal } = {}): Promise<{ handle: ProductionHandle; prepare: RunResult; run: RunResult | null }> {
  const prepForce = o.force === 'all' ? 'all' : o.force?.filter(f => PREPARE_STAGES.includes(f));
  const p = await prepare(cfg, target, { ...(prepForce && (prepForce === 'all' || prepForce.length) ? { force: prepForce } : {}), ...(o.signal ? { signal: o.signal } : {}) });
  if (!p.result.ok) return { handle: p.handle, prepare: p.result, run: null };
  const runForce = o.force === 'all' ? 'all' : o.force?.filter(f => RUN_STAGES.includes(f));
  const r = await run(cfg, target, { ...(runForce && (runForce === 'all' || runForce.length) ? { force: runForce } : {}), ...(o.signal ? { signal: o.signal } : {}) });
  return { handle: r.handle, prepare: p.result, run: r.result };
}

export function buildReport(h: ProductionHandle): ProductionReport {
  const st: ProductionState = h.orch.state();
  const ids = h.orch.stageIds();
  const stages = ids.map(id => {
    const r = st.stages[id];
    return {
      id, status: r?.status ?? 'pending', reason: r?.reason ?? null, ms: r?.ms ?? null, cached: r?.status === 'skipped', outputs: r?.outputs.length ?? 0,
      ...(r?.error ? { error: r.error } : {}),
    };
  });
  const fin = st.stages.finalize;
  const complete = fin?.status === 'completed' || fin?.status === 'skipped';
  let qc: ProductionReport['qc'] = null;
  try {
    const q = JSON.parse(fs.readFileSync(path.join(h.paths.qc, 'qc.json'), 'utf8')) as { ok: boolean; summary: unknown };
    qc = { ok: q.ok, summary: q.summary };
  } catch {
    qc = null;
  }
  const last = st.runs[st.runs.length - 1];
  return {
    contract: 'reel.productionreport/v1', project: h.projectId, engine: ENGINE_VERSION, complete: complete && qc?.ok === true,
    stages,
    totals: { ms: last?.ms ?? 0, ran: stages.filter(s => s.status === 'completed').map(s => s.id), reused: stages.filter(s => s.status === 'skipped').map(s => s.id) },
    outputs: complete ? fin!.outputs : [],
    qc,
  };
}

function writeReport(h: ProductionHandle): ProductionReport {
  const r = buildReport(h);
  fs.mkdirSync(h.paths.production, { recursive: true });
  fs.writeFileSync(path.join(h.paths.production, 'report.json'), JSON.stringify(r, null, 2) + '\n');
  if (r.complete) fs.writeFileSync(path.join(h.paths.out, 'production.json'), JSON.stringify(r, null, 2) + '\n');
  return r;
}

export async function status(cfg: EngineConfig, target: string): Promise<{ handle: ProductionHandle; stages: Awaited<ReturnType<Orchestrator['inspect']>>; prepared: boolean; report: ProductionReport }> {
  const h = open(cfg, target);
  return { handle: h, stages: await h.orch.inspect(), prepared: fs.existsSync(lockFile(h)), report: buildReport(h) };
}
