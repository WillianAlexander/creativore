// Production orchestrator: runs stages in dependency order, decides per stage whether its recorded result is still
// valid (identity + output integrity), records states, reasons, timings and errors in state.json, resumes after
// failures or interruptions, refuses concurrent runs of the same project and supports single-stage and forced runs.
//
// Stage identity = sha256 of {stage id, stage version, the stage's own inputs/config/tools descriptor, and the
// OUTPUT hashes of its dependencies}. Using output hashes (not dependency identities) means a dependency that reruns
// and writes the same bytes does not invalidate anything after it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EngineError } from '../shared/errors.js';

export type StageStatus = 'pending' | 'running' | 'completed' | 'failed' | 'skipped';

export interface StageDescriptor {
  inputs: unknown;
  config: unknown;
  tools: unknown;
}

export interface StageContext {
  signal: AbortSignal;
  /** Records of the dependency stages (outputs, meta) as of this run. */
  deps: Record<string, StageRecord>;
}

export interface StageDef {
  id: string;
  version: number;
  deps: string[];
  phase: 'prepare' | 'run';
  /** Cheap, side-effect-free description of everything the stage's result depends on. */
  identity(ctx: StageContext): Promise<StageDescriptor>;
  /** Does the work; returns the files/folders it produced. */
  run(ctx: StageContext): Promise<{ outputs: string[]; meta?: Record<string, unknown> }>;
}

export interface OutputFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface StageRecord {
  stage: string;
  version: number;
  status: StageStatus;
  identity: string;
  parts: Record<string, string>;
  reason?: string;
  startedAt?: string;
  endedAt?: string;
  ms?: number;
  outputs: OutputFile[];
  outputHash: string;
  meta?: Record<string, unknown>;
  /** Output hashes of the dependencies this result was built from (explains "dependency output changed"). */
  depHashes?: Record<string, string | null>;
  error?: { code: string; message: string };
}

export interface ProductionState {
  contract: 'reel.production/v1';
  project: string;
  stages: Record<string, StageRecord>;
  runs: Array<{ id: string; startedAt: string; endedAt?: string; ok?: boolean; stages: string[]; ms?: number }>;
}

export interface RunOptions {
  /** Run only this stage (its dependencies must be up to date). */
  only?: string;
  /** Restrict a full run to these stages and their dependencies (e.g. the prepare phase). */
  targets?: string[];
  force?: 'all' | string[];
  /** Stages that must already be up to date and are never executed (run mode: the prepare phase). */
  frozen?: string[];
  signal?: AbortSignal;
}

export interface RunResult {
  ok: boolean;
  ran: string[];
  skipped: string[];
  failed: string[];
  pending: string[];
  ms: number;
}

export interface OrchestratorOptions {
  project: string;
  stateDir: string;
  /** Output paths are recorded relative to this folder. */
  root: string;
  stages: StageDef[];
}

const sha = (x: unknown): string => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');

/** Checks ids, dependencies and cycles; returns a stable topological order (declaration order among peers). */
export function validateGraph(stages: StageDef[]): string[] {
  const ids = new Set<string>();
  for (const s of stages) {
    if (ids.has(s.id)) throw new EngineError('USAGE', `duplicate stage id "${s.id}"`);
    ids.add(s.id);
  }
  for (const s of stages) for (const d of s.deps) if (!ids.has(d)) throw new EngineError('USAGE', `stage "${s.id}" has an unknown dependency "${d}"`);
  const order: string[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const byId = new Map(stages.map(s => [s.id, s]));
  const visit = (id: string, trail: string[]): void => {
    const st = state.get(id);
    if (st === 'done') return;
    if (st === 'visiting') throw new EngineError('USAGE', `dependency cycle: ${[...trail, id].join(' → ')}`);
    state.set(id, 'visiting');
    for (const d of byId.get(id)!.deps) visit(d, [...trail, id]);
    state.set(id, 'done');
    order.push(id);
  };
  for (const s of stages) visit(s.id, []);
  return order;
}

function hashTree(p: string, root: string): OutputFile[] {
  const st = fs.statSync(p);
  const files = st.isDirectory()
    ? fs.readdirSync(p, { withFileTypes: true, recursive: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name))
    : [p];
  return files
    .map(f => {
      const buf = fs.readFileSync(f);
      return { path: path.relative(root, f).split(path.sep).join('/'), sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
    })
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class Orchestrator {
  private st: ProductionState;
  private readonly order: string[];
  private readonly byId: Map<string, StageDef>;

  constructor(private readonly opts: OrchestratorOptions) {
    this.order = validateGraph(opts.stages);
    this.byId = new Map(opts.stages.map(s => [s.id, s]));
    this.st = this.load();
  }

  private get stateFile(): string {
    return path.join(this.opts.stateDir, 'state.json');
  }

  private load(): ProductionState {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as ProductionState;
      if (s.contract === 'reel.production/v1' && s.project === this.opts.project) return s;
    } catch {
      /* no state yet */
    }
    return { contract: 'reel.production/v1', project: this.opts.project, stages: {}, runs: [] };
  }

  private save(): void {
    fs.mkdirSync(this.opts.stateDir, { recursive: true });
    const tmp = `${this.stateFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.st, null, 2) + '\n');
    fs.renameSync(tmp, this.stateFile);
  }

  state(): ProductionState {
    return this.st;
  }

  stageIds(): string[] {
    return [...this.order];
  }

  // ---- lock ----
  private lockFile(): string {
    return path.join(this.opts.stateDir, 'lock.json');
  }

  private acquire(): void {
    fs.mkdirSync(this.opts.stateDir, { recursive: true });
    const f = this.lockFile();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(f, JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }), { flag: 'wx' });
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        let held: { pid: number; host: string; startedAt: string } | null = null;
        try {
          held = JSON.parse(fs.readFileSync(f, 'utf8'));
        } catch {
          held = null;
        }
        const live = held && held.host === os.hostname() && pidAlive(held.pid);
        if (live || (held && held.host !== os.hostname())) {
          throw new EngineError('PRODUCTION_LOCKED', `project "${this.opts.project}" is being produced by pid ${held!.pid} on ${held!.host} since ${held!.startedAt}`, `wait for it, or delete ${f} if that process is gone`);
        }
        fs.rmSync(f, { force: true }); // stale: its process is gone
      }
    }
    throw new EngineError('PRODUCTION_LOCKED', `cannot take the production lock ${f}`);
  }

  private release(): void {
    fs.rmSync(this.lockFile(), { force: true });
  }

  // ---- identity and validity ----
  private async descriptor(def: StageDef, ctx: StageContext): Promise<{ identity: string; parts: Record<string, string> }> {
    const d = await def.identity(ctx);
    const parts = {
      version: sha(def.version),
      inputs: sha(d.inputs ?? null),
      config: sha(d.config ?? null),
      tools: sha(d.tools ?? null),
      deps: sha(def.deps.map(x => [x, this.st.stages[x]?.outputHash ?? null])),
    };
    return { identity: sha({ stage: def.id, ...parts }), parts };
  }

  /** Why the recorded result cannot be reused, or null when it can. */
  private staleReason(def: StageDef, rec: StageRecord | undefined, identity: string, parts: Record<string, string>): string | null {
    if (!rec) return 'never ran';
    if (rec.stage !== def.id || rec.version !== def.version) return rec.version !== def.version ? 'stage version changed' : 'record belongs to another stage';
    if (rec.status === 'running') return 'interrupted';
    if (rec.status !== 'completed' && rec.status !== 'skipped') return rec.status === 'failed' ? 'previous run failed' : 'not run yet';
    if (rec.identity !== identity) {
      const changed = Object.keys(parts).filter(k => rec.parts?.[k] !== parts[k]);
      if (changed.includes('deps') && changed.length === 1) {
        const before = rec.depHashes ?? {};
        const changedDeps = def.deps.filter(x => before[x] !== (this.st.stages[x]?.outputHash ?? null));
        return `dependency output changed: ${changedDeps.join(', ') || def.deps.join(', ')}`;
      }
      return `${changed.join(', ') || 'identity'} changed`;
    }
    for (const o of rec.outputs) {
      const f = path.join(this.opts.root, o.path);
      if (!fs.existsSync(f)) return `output missing: ${o.path}`;
      const h = createHash('sha256').update(fs.readFileSync(f)).digest('hex');
      if (h !== o.sha256) return `output changed: ${o.path}`;
    }
    return null;
  }

  /** Read-only report of which stages are up to date (for `reel status` and single-stage checks). */
  async inspect(): Promise<Array<{ id: string; status: StageStatus; upToDate: boolean; reason: string | null }>> {
    const out = [];
    const ctx: StageContext = { signal: new AbortController().signal, deps: this.st.stages };
    for (const id of this.order) {
      const def = this.byId.get(id)!;
      const rec = this.st.stages[id];
      let reason: string | null;
      try {
        const { identity, parts } = await this.descriptor(def, ctx);
        reason = this.staleReason(def, rec, identity, parts);
      } catch (e) {
        reason = `cannot compute identity: ${(e as Error).message}`;
      }
      out.push({ id, status: rec?.status ?? 'pending', upToDate: reason === null, reason });
    }
    return out;
  }

  // ---- run ----
  async run(o: RunOptions = {}): Promise<RunResult> {
    const t0 = Date.now();
    if (o.only && !this.byId.has(o.only)) throw new EngineError('USAGE', `unknown stage "${o.only}" (stages: ${this.order.join(', ')})`);
    let order = this.order;
    if (o.targets) {
      const keep = new Set<string>();
      const add = (id: string): void => {
        if (keep.has(id)) return;
        keep.add(id);
        for (const d of this.byId.get(id)!.deps) add(d);
      };
      for (const t of o.targets) add(t);
      order = this.order.filter(id => keep.has(id));
    }
    if (o.only) {
      // its dependencies must be done and still current
      const ctx: StageContext = { signal: new AbortController().signal, deps: this.st.stages };
      const notReady: string[] = [];
      for (const d of this.byId.get(o.only)!.deps) {
        const def = this.byId.get(d)!;
        const { identity, parts } = await this.descriptor(def, ctx);
        const why = this.staleReason(def, this.st.stages[d], identity, parts);
        if (why) notReady.push(`${d} (${why === 'never ran' ? 'not run' : why.startsWith('inputs') || why.includes('changed') ? `out of date: ${why}` : why})`);
      }
      if (notReady.length) throw new EngineError('DEPENDENCY_NOT_READY', `stage "${o.only}" needs: ${notReady.join('; ')}`, 'run the full production or those stages first');
      order = [o.only];
    }

    if (o.frozen?.length) {
      const frozen = new Set(o.frozen);
      if (o.force === 'all' || (Array.isArray(o.force) && o.force.some(f => frozen.has(f)))) {
        throw new EngineError('USAGE', `cannot force prepared stages (${[...frozen].join(', ')}) from run; use prepare --force`);
      }
      const ctx: StageContext = { signal: new AbortController().signal, deps: this.st.stages };
      const stale: string[] = [];
      for (const id of this.order.filter(x => frozen.has(x))) {
        const def = this.byId.get(id)!;
        const { identity, parts } = await this.descriptor(def, ctx);
        const why = this.staleReason(def, this.st.stages[id], identity, parts);
        if (why) stale.push(`${id} (${why})`);
      }
      if (stale.length) throw new EngineError('PREPARE_STALE', `prepared data changed or is missing: ${stale.join('; ')}`, 'run reel prepare again');
    }
    this.acquire();
    const signal = o.signal ?? new AbortController().signal;
    const runRec = { id: new Date().toISOString().replace(/[:.]/g, '-'), startedAt: new Date().toISOString(), stages: order } as ProductionState['runs'][number];
    this.st.runs.push(runRec);
    const result: RunResult = { ok: true, ran: [], skipped: [], failed: [], pending: [], ms: 0 };
    try {
      // a stage left "running" by an interrupted process is pending again
      for (const rec of Object.values(this.st.stages)) if (rec.status === 'running') rec.reason = 'interrupted';
      for (const id of order) {
        const def = this.byId.get(id)!;
        const prev = this.st.stages[id];
        const blocked = def.deps.find(d => !['completed', 'skipped'].includes(this.st.stages[d]?.status ?? ''));
        if (blocked || signal.aborted) {
          const why = signal.aborted ? 'cancelled before start' : `dependency ${blocked} ${this.st.stages[blocked!]?.status === 'failed' ? 'failed' : 'not done'}`;
          this.st.stages[id] = { ...(prev ?? { stage: id, version: def.version, identity: '', parts: {}, outputs: [], outputHash: '' }), status: 'pending', reason: why };
          result.pending.push(id);
          continue;
        }
        const ctx: StageContext = { signal, deps: Object.fromEntries(def.deps.map(d => [d, this.st.stages[d]!])) };
        const { identity, parts } = await this.descriptor(def, ctx);
        const forced = o.force === 'all' || (Array.isArray(o.force) && o.force.includes(id));
        const stale = prev?.status === 'running' ? 'interrupted' : this.staleReason(def, prev, identity, parts);
        if (!forced && stale === null) {
          // a frozen (prepared) stage keeps its record as prepare left it; others are marked as reused
          if (!o.frozen?.includes(id)) this.st.stages[id] = { ...prev!, status: 'skipped', reason: 'up to date (identity and output hashes match)' };
          result.skipped.push(id);
          continue;
        }
        const started = Date.now();
        this.st.stages[id] = { stage: id, version: def.version, status: 'running', identity, parts, reason: forced ? 'forced' : stale!, startedAt: new Date(started).toISOString(), outputs: [], outputHash: '' };
        this.save();
        try {
          const r = await def.run(ctx);
          if (signal.aborted) throw new EngineError('USAGE', 'cancelled');
          const outputs = r.outputs.flatMap(p => hashTree(p, this.opts.root)).sort((a, b) => (a.path < b.path ? -1 : 1));
          this.st.stages[id] = {
            ...this.st.stages[id]!,
            status: 'completed',
            endedAt: new Date().toISOString(),
            ms: Date.now() - started,
            outputs,
            outputHash: sha(outputs.map(f => [f.path, f.sha256])),
            ...(r.meta ? { meta: r.meta } : {}),
            depHashes: Object.fromEntries(def.deps.map(d => [d, this.st.stages[d]?.outputHash ?? null])),
          };
          result.ran.push(id);
        } catch (e) {
          const err = e as EngineError;
          this.st.stages[id] = {
            ...this.st.stages[id]!,
            status: 'failed',
            endedAt: new Date().toISOString(),
            ms: Date.now() - started,
            error: { code: signal.aborted ? 'CANCELLED' : (err.code ?? 'STAGE_FAILED'), message: String(err.message ?? err) },
          };
          result.failed.push(id);
          result.ok = false;
        }
        this.save();
      }
      if (result.pending.length) result.ok = false;
    } finally {
      result.ms = Date.now() - t0;
      runRec.endedAt = new Date().toISOString();
      runRec.ok = result.ok;
      runRec.ms = result.ms;
      this.save();
      this.release();
    }
    return result;
  }
}
