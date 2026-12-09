// U3: orchestrator core with small file-writing stages (no media tools): graph checks, order, states, identities,
// byte-identical dependency rule, integrity, failure and resume, interruption, force, single stage, lock, cancel.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Orchestrator, validateGraph, type StageDef } from '../src/production/orchestrator.js';

interface Env {
  dir: string;
  inputs: Record<string, string>;
  calls: string[];
  fail: Set<string>;
}

/** A stage that reads env.inputs[key] and writes "<id>.txt" = its input + its deps' outputs. */
function stage(env: Env, id: string, deps: string[], opts: { key?: string; constant?: boolean } = {}): StageDef {
  return {
    id,
    version: 1,
    deps,
    phase: 'run',
    async identity() {
      return { inputs: env.inputs[opts.key ?? id] ?? '', config: {}, tools: { fake: 1 } };
    },
    async run(ctx) {
      env.calls.push(id);
      if (env.fail.has(id)) throw new Error(`${id} exploded`);
      const depText = deps.map(d => fs.readFileSync(path.join(env.dir, `${d}.txt`), 'utf8')).join('+');
      const out = path.join(env.dir, `${id}.txt`);
      fs.writeFileSync(out, opts.constant ? `${id}:constant` : `${id}(${env.inputs[opts.key ?? id] ?? ''})[${depText}]`);
      if (ctx.signal.aborted) throw new Error('aborted');
      return { outputs: [out], meta: { wrote: path.basename(out) } };
    },
  };
}

function setup(): { env: Env; defs: StageDef[]; orch: () => Orchestrator; done(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-orch-'));
  const env: Env = { dir, inputs: { a: '1', b: '1', c: '1', d: '1' }, calls: [], fail: new Set() };
  // a → b → c ;  a → d  (b and d independent)
  const defs = [stage(env, 'a', []), stage(env, 'b', ['a']), stage(env, 'c', ['b']), stage(env, 'd', ['a'])];
  return { env, defs, orch: () => new Orchestrator({ project: 'p', stateDir: path.join(dir, 'production'), root: dir, stages: defs }), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const statuses = (o: Orchestrator) => Object.fromEntries(Object.entries(o.state().stages).map(([k, v]) => [k, v.status]));

test('graph validation: unknown dependency, cycle, duplicate id', () => {
  const env: Env = { dir: os.tmpdir(), inputs: {}, calls: [], fail: new Set() };
  assert.throws(() => validateGraph([stage(env, 'a', ['zz'])]), /unknown dependency "zz"/);
  assert.throws(() => validateGraph([stage(env, 'a', ['b']), stage(env, 'b', ['a'])]), /cycle/);
  assert.throws(() => validateGraph([stage(env, 'a', []), stage(env, 'a', [])]), /duplicate/);
  assert.deepEqual(validateGraph([stage(env, 'b', ['a']), stage(env, 'a', [])]), ['a', 'b'], 'topological order');
});

test('full run: dependency order, every stage completed, outputs hashed, timings and state saved', async () => {
  const s = setup();
  try {
    const o = s.orch();
    const r = await o.run();
    assert.equal(r.ok, true);
    assert.deepEqual(s.env.calls, ['a', 'b', 'c', 'd']);
    assert.deepEqual(statuses(o), { a: 'completed', b: 'completed', c: 'completed', d: 'completed' });
    const rec = o.state().stages.c!;
    assert.match(rec.identity, /^[0-9a-f]{64}$/);
    assert.equal(rec.outputs.length, 1);
    assert.match(rec.outputs[0]!.sha256, /^[0-9a-f]{64}$/);
    assert.ok(rec.ms! >= 0 && rec.startedAt && rec.endedAt);
    assert.deepEqual(rec.meta, { wrote: 'c.txt' });
    assert.ok(fs.existsSync(path.join(s.env.dir, 'production', 'state.json')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.env.dir, 'production', 'state.json'), 'utf8')).contract, 'reel.production/v1');
  } finally {
    s.done();
  }
});

test('second run reuses everything (skipped, reason up to date) without calling any stage', async () => {
  const s = setup();
  try {
    await s.orch().run();
    s.env.calls.length = 0;
    const o = s.orch();
    await o.run();
    assert.deepEqual(s.env.calls, []);
    assert.deepEqual(statuses(o), { a: 'skipped', b: 'skipped', c: 'skipped', d: 'skipped' });
    assert.match(o.state().stages.a!.reason!, /up to date/);
  } finally {
    s.done();
  }
});

test('selective invalidation: changing b reruns b and c only; a and d are reused', async () => {
  const s = setup();
  try {
    await s.orch().run();
    s.env.calls.length = 0;
    s.env.inputs.b = '2';
    const o = s.orch();
    await o.run();
    assert.deepEqual(s.env.calls, ['b', 'c']);
    assert.equal(o.state().stages.b!.reason, 'inputs changed');
    assert.equal(o.state().stages.c!.reason, 'dependency output changed: b');
    assert.equal(o.state().stages.d!.status, 'skipped');
  } finally {
    s.done();
  }
});

test('a dependency that reruns but writes the same bytes does not invalidate its dependants', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-orch-same-'));
  try {
    const env: Env = { dir, inputs: { a: '1', b: '1' }, calls: [], fail: new Set() };
    const defs = [stage(env, 'a', [], { constant: true }), stage(env, 'b', ['a'])];
    const mk = () => new Orchestrator({ project: 'p', stateDir: path.join(dir, 'production'), root: dir, stages: defs });
    await mk().run();
    env.calls.length = 0;
    env.inputs.a = '2'; // a's identity changes, its output bytes do not
    const o = mk();
    await o.run();
    assert.deepEqual(env.calls, ['a'], 'b not rerun');
    assert.equal(o.state().stages.b!.status, 'skipped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('integrity: a tampered or deleted output is detected and the stage reruns', async () => {
  const s = setup();
  try {
    await s.orch().run();
    s.env.calls.length = 0;
    fs.appendFileSync(path.join(s.env.dir, 'd.txt'), 'tampered');
    let o = s.orch();
    await o.run();
    assert.deepEqual(s.env.calls, ['d']);
    assert.match(o.state().stages.d!.reason!, /output changed/);
    s.env.calls.length = 0;
    fs.rmSync(path.join(s.env.dir, 'c.txt'));
    o = s.orch();
    await o.run();
    assert.deepEqual(s.env.calls, ['c']);
    assert.match(o.state().stages.c!.reason!, /output missing/);
  } finally {
    s.done();
  }
});

test('failure: the failed stage and its dependants stop, independent stages continue; resume picks up from the failure', async () => {
  const s = setup();
  try {
    s.env.fail.add('b');
    const o = s.orch();
    const r = await o.run();
    assert.equal(r.ok, false);
    assert.deepEqual(statuses(o), { a: 'completed', b: 'failed', c: 'pending', d: 'completed' });
    assert.match(o.state().stages.b!.error!.message, /b exploded/);
    assert.match(o.state().stages.c!.reason!, /dependency b failed/);
    s.env.fail.clear();
    s.env.calls.length = 0;
    const o2 = s.orch();
    const r2 = await o2.run();
    assert.equal(r2.ok, true);
    assert.deepEqual(s.env.calls, ['b', 'c'], 'a and d reused');
    assert.equal(o2.state().runs.length, 2, 'run history kept');
  } finally {
    s.done();
  }
});

test('interrupted run: a stage left "running" is treated as pending and rerun', async () => {
  const s = setup();
  try {
    await s.orch().run();
    const f = path.join(s.env.dir, 'production', 'state.json');
    const st = JSON.parse(fs.readFileSync(f, 'utf8'));
    st.stages.c.status = 'running';
    fs.writeFileSync(f, JSON.stringify(st));
    s.env.calls.length = 0;
    const o = s.orch();
    await o.run();
    assert.deepEqual(s.env.calls, ['c']);
    assert.match(o.state().stages.c!.reason!, /interrupted/);
  } finally {
    s.done();
  }
});

test('force: all stages, or one stage (dependants rerun only if its output bytes change)', async () => {
  const s = setup();
  try {
    await s.orch().run();
    s.env.calls.length = 0;
    await s.orch().run({ force: 'all' });
    assert.deepEqual(s.env.calls, ['a', 'b', 'c', 'd']);
    s.env.calls.length = 0;
    const o = s.orch();
    await o.run({ force: ['b'] });
    assert.deepEqual(s.env.calls, ['b'], 'b rewrote identical bytes, so c stays valid');
    assert.equal(o.state().stages.b!.reason, 'forced');
  } finally {
    s.done();
  }
});

test('single stage: refused while dependencies are not ready, runs alone when they are', async () => {
  const s = setup();
  try {
    await assert.rejects(s.orch().run({ only: 'c' }), (e: Error & { code?: string }) => e.code === 'DEPENDENCY_NOT_READY' && /b/.test(e.message));
    await s.orch().run();
    s.env.inputs.c = '9';
    s.env.calls.length = 0;
    const o = s.orch();
    await o.run({ only: 'c' });
    assert.deepEqual(s.env.calls, ['c']);
    // a stale dependency (its inputs changed since it ran) is refused too
    s.env.inputs.b = '5';
    await assert.rejects(s.orch().run({ only: 'c' }), (e: Error & { code?: string }) => e.code === 'DEPENDENCY_NOT_READY' && /b.*out of date/.test(e.message));
    await assert.rejects(s.orch().run({ only: 'zz' }), /unknown stage/);
  } finally {
    s.done();
  }
});

test('lock: a live run blocks another; a stale lock from a dead process is taken over', async () => {
  const s = setup();
  try {
    fs.mkdirSync(path.join(s.env.dir, 'production'), { recursive: true });
    const lock = path.join(s.env.dir, 'production', 'lock.json');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString() }));
    await assert.rejects(s.orch().run(), (e: Error & { code?: string }) => e.code === 'PRODUCTION_LOCKED');
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), startedAt: new Date().toISOString() }));
    const r = await s.orch().run();
    assert.equal(r.ok, true);
    assert.equal(fs.existsSync(lock), false, 'lock released');
  } finally {
    s.done();
  }
});

test('cancellation: an aborted run marks the running stage failed (CANCELLED) and runs nothing after it', async () => {
  const s = setup();
  try {
    const ac = new AbortController();
    const o = s.orch();
    s.env.inputs.a = 'x';
    const origRun = (o as unknown as { opts: { stages: StageDef[] } }).opts.stages[1]!.run;
    (o as unknown as { opts: { stages: StageDef[] } }).opts.stages[1]!.run = async ctx => {
      ac.abort();
      return origRun(ctx);
    };
    const r = await o.run({ signal: ac.signal });
    assert.equal(r.ok, false);
    assert.equal(o.state().stages.b!.status, 'failed');
    assert.equal(o.state().stages.b!.error!.code, 'CANCELLED');
    assert.equal(o.state().stages.c!.status, 'pending');
    assert.equal(o.state().stages.d!.status, 'pending');
  } finally {
    s.done();
  }
});

test('frozen stages (the prepare phase seen from run): reused when current, PREPARE_STALE when not, never executed', async () => {
  const s = setup();
  try {
    await s.orch().run();
    s.env.calls.length = 0;
    s.env.inputs.b = 'prepared-again';
    await s.orch().run({ targets: ['b'] }); // "prepare" rebuilds b
    assert.equal(s.orch().state().stages.b!.status, 'completed');
    s.env.calls.length = 0;
    await s.orch().run({ frozen: ["a", "b"], force: ["c"] });
    assert.deepEqual(s.env.calls, ['c'], 'frozen a/b reused, c forced');
    assert.equal(s.orch().state().stages.b!.status, 'completed', 'a frozen stage keeps the status prepare recorded');
    s.env.inputs.b = 'changed';
    s.env.calls.length = 0;
    await assert.rejects(s.orch().run({ frozen: ['a', 'b'] }), (e: Error & { code?: string }) => e.code === 'PREPARE_STALE' && /b/.test(e.message));
    assert.deepEqual(s.env.calls, [], 'nothing ran');
    // a forced frozen stage is a contradiction: refused
    await assert.rejects(s.orch().run({ frozen: ['a'], force: 'all' }), (e: Error & { code?: string }) => e.code === 'PREPARE_STALE' || e.code === 'USAGE');
  } finally {
    s.done();
  }
});

test('state.json validates against reel.production/v1', async () => {
  const { schemaValidator } = await import('../src/contracts/registry.js');
  const s = setup();
  try {
    s.env.fail.add('d');
    await s.orch().run();
    const st = JSON.parse(fs.readFileSync(path.join(s.env.dir, 'production', 'state.json'), 'utf8'));
    const v = schemaValidator('production', 1);
    assert.equal(v(st), true, JSON.stringify(v.errors));
  } finally {
    s.done();
  }
});
