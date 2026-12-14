// Contract registry: which contract versions this engine understands, their JSON Schemas (AJV, draft 2020-12),
// and how a document declares its version ("contract": "reel.<kind>/v<major>").
import fs from 'node:fs';
import path from 'node:path';
import { Ajv2020, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { IssueList, type Issue } from './issues.js';

export type ContractKind = 'project' | 'scenes' | 'template' | 'theme' | 'timeline' | 'resolved' | 'voice' | 'audiotimeline' | 'audioreport' | 'production' | 'preparelock' | 'render' | 'mux' | 'finalqc' | 'productionreport' | 'agentconfig' | 'agentjob' | 'agentcapabilities' | 'agentjobrecord' | 'agentjobstate' | 'agentjobevent' | 'agentqueue' | 'agentlock' | 'agentcoordinator' | 'agentlease' | 'agentprogress' | 'agentattempt' | 'agentartifacts' | 'clip' | 'script';

interface ContractSpec {
  /** Major versions this engine reads, newest last. */
  supported: number[];
  schemaFile: (major: number) => string;
}

export const CONTRACTS: Record<ContractKind, ContractSpec> = {
  project: { supported: [1], schemaFile: v => `v${v}/project.schema.json` },
  scenes: { supported: [1], schemaFile: v => `v${v}/scenes.schema.json` },
  template: { supported: [1], schemaFile: v => `v${v}/template.schema.json` },
  theme: { supported: [1], schemaFile: v => `v${v}/theme.schema.json` },
  timeline: { supported: [1], schemaFile: v => `v${v}/timeline.schema.json` },
  resolved: { supported: [1], schemaFile: v => `v${v}/resolved.schema.json` },
  voice: { supported: [1], schemaFile: v => `v${v}/voice.schema.json` },
  audiotimeline: { supported: [1], schemaFile: v => `v${v}/audio-timeline.schema.json` },
  audioreport: { supported: [1], schemaFile: v => `v${v}/audio-report.schema.json` },
  production: { supported: [1], schemaFile: v => `v${v}/production.schema.json` },
  preparelock: { supported: [1], schemaFile: v => `v${v}/prepare-lock.schema.json` },
  render: { supported: [1], schemaFile: v => `v${v}/render.schema.json` },
  mux: { supported: [1], schemaFile: v => `v${v}/mux.schema.json` },
  finalqc: { supported: [1], schemaFile: v => `v${v}/final-qc.schema.json` },
  productionreport: { supported: [1], schemaFile: v => `v${v}/production-report.schema.json` },
  agentconfig: { supported: [1], schemaFile: v => `v${v}/agent-config.schema.json` },
  agentjob: { supported: [1], schemaFile: v => `v${v}/agent-job.schema.json` },
  agentcapabilities: { supported: [1], schemaFile: v => `v${v}/agent-capabilities.schema.json` },
  agentjobrecord: { supported: [1], schemaFile: v => `v${v}/agent-jobrecord.schema.json` },
  agentjobstate: { supported: [1], schemaFile: v => `v${v}/agent-jobstate.schema.json` },
  agentjobevent: { supported: [1], schemaFile: v => `v${v}/agent-jobevent.schema.json` },
  agentqueue: { supported: [1], schemaFile: v => `v${v}/agent-queue.schema.json` },
  agentlock: { supported: [1], schemaFile: v => `v${v}/agent-lock.schema.json` },
  agentcoordinator: { supported: [1], schemaFile: v => `v${v}/agent-coordinator.schema.json` },
  agentlease: { supported: [1], schemaFile: v => `v${v}/agent-lease.schema.json` },
  agentprogress: { supported: [1], schemaFile: v => `v${v}/agent-progress.schema.json` },
  agentattempt: { supported: [1], schemaFile: v => `v${v}/agent-attempt.schema.json` },
  agentartifacts: { supported: [1], schemaFile: v => `v${v}/agent-artifacts.schema.json` },
  clip: { supported: [1], schemaFile: v => `v${v}/clip.schema.json` },
  script: { supported: [1], schemaFile: v => `v${v}/script.schema.json` },
};

/** Upgrades a document from major N to N+1. None exist yet: v1 is the first contract. */
export type Migration = (doc: Record<string, unknown>) => Record<string, unknown>;
export const MIGRATIONS: Partial<Record<ContractKind, Record<number, Migration>>> = {};

export function currentVersion(kind: ContractKind): number {
  return CONTRACTS[kind].supported[CONTRACTS[kind].supported.length - 1]!;
}

export function contractId(kind: ContractKind, major = currentVersion(kind)): string {
  return `reel.${kind}/v${major}`;
}

const CONTRACT_RE = /^reel\.([a-z]+)\/v(\d+)$/;

export interface ContractCheck {
  major: number | null;
  issues: Issue[];
}

/** Reads and checks the "contract" field before any schema validation. */
export function checkContract(doc: unknown, kind: ContractKind, file: string): ContractCheck {
  const issues = new IssueList();
  const supported = CONTRACTS[kind].supported;
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    issues.error('NOT_AN_OBJECT', file, '', `${file} must contain a JSON object`);
    return { major: null, issues: issues.items };
  }
  const c = (doc as Record<string, unknown>).contract;
  if (typeof c !== 'string') {
    issues.error('CONTRACT_MISSING', file, '/contract', `missing "contract"; expected "${contractId(kind)}"`);
    return { major: null, issues: issues.items };
  }
  const m = CONTRACT_RE.exec(c);
  if (!m) {
    issues.error('CONTRACT_INVALID', file, '/contract', `"${c}" is not a contract id; expected "${contractId(kind)}"`);
    return { major: null, issues: issues.items };
  }
  if (m[1] !== kind) {
    issues.error('CONTRACT_KIND_MISMATCH', file, '/contract', `"${c}" is a ${m[1]} contract, but ${file} must be a ${kind} (${contractId(kind)})`);
    return { major: null, issues: issues.items };
  }
  const major = Number(m[2]);
  if (!supported.includes(major)) {
    const newest = currentVersion(kind);
    const why = major > newest
      ? `it is newer than this engine supports (up to v${newest}); upgrade reel-engine`
      : `no migration from v${major} exists (supported: ${supported.map(v => 'v' + v).join(', ')})`;
    issues.error('CONTRACT_UNSUPPORTED', file, '/contract', `"${c}" is not supported: ${why}`);
    return { major: null, issues: issues.items };
  }
  return { major, issues: issues.items };
}

function packageRoot(): string {
  let dir = import.meta.dirname;
  for (;;) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg) && fs.existsSync(path.join(dir, 'schemas'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) throw new Error('reel-engine package root (with schemas/) not found');
    dir = up;
  }
}

export const SCHEMAS_DIR = path.join(packageRoot(), 'schemas');

const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;

function newAjv(): Ajv2020 {
  // strict mode catches typos in schemas (unknown keywords, ignored defaults); strictRequired is off because
  // conditional "then: { required: [...] }" blocks legitimately name properties declared next to the if/then.
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, allowUnionTypes: true, useDefaults: false });
  addFormats(ajv);
  return ajv;
}

function loadSchema(rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(SCHEMAS_DIR, rel), 'utf8')) as Record<string, unknown>;
}

let contractAjv: Ajv2020 | null = null;
const compiled = new Map<string, ValidateFunction>();

/** One AJV instance holds the common definitions plus every supported contract schema. */
function ajvForContracts(): Ajv2020 {
  if (contractAjv) return contractAjv;
  const ajv = newAjv();
  const majors = new Set(Object.values(CONTRACTS).flatMap(c => c.supported));
  for (const v of majors) ajv.addSchema(loadSchema(`v${v}/common.schema.json`));
  for (const [kind, spec] of Object.entries(CONTRACTS) as Array<[ContractKind, ContractSpec]>) {
    for (const v of spec.supported) ajv.addSchema(loadSchema(spec.schemaFile(v)), contractId(kind, v));
  }
  contractAjv = ajv;
  return ajv;
}

export function schemaValidator(kind: ContractKind, major: number): ValidateFunction {
  const key = contractId(kind, major);
  let fn = compiled.get(key);
  if (!fn) {
    fn = ajvForContracts().getSchema(key);
    if (!fn) throw new Error(`schema for ${key} not registered`);
    compiled.set(key, fn);
  }
  return fn;
}

export function ajvErrorsToIssues(errors: ErrorObject[] | null | undefined, file: string, code = 'SCHEMA', prefix = ''): Issue[] {
  const list = new IssueList();
  for (const e of errors ?? []) {
    // "if/then" and "oneOf" add a summary error next to the precise one; keep the precise ones only.
    if (e.keyword === 'if') continue;
    let msg = e.message ?? 'is invalid';
    if (e.keyword === 'additionalProperties') msg = `unknown property "${(e.params as { additionalProperty: string }).additionalProperty}"`;
    if (e.keyword === 'required') msg = `missing required property "${(e.params as { missingProperty: string }).missingProperty}"`;
    if (e.keyword === 'enum') msg = `must be one of ${JSON.stringify((e.params as { allowedValues: unknown[] }).allowedValues)}`;
    if (e.keyword === 'const') msg = `must be ${JSON.stringify((e.params as { allowedValue: unknown }).allowedValue)}`;
    list.error(code, file, prefix + e.instancePath, msg);
  }
  return list.items;
}

/** Contract check + schema validation of one document. */
export function validateDocument(doc: unknown, kind: ContractKind, file: string): { ok: boolean; major: number | null; issues: Issue[] } {
  const c = checkContract(doc, kind, file);
  if (c.major === null) return { ok: false, major: null, issues: c.issues };
  const fn = schemaValidator(kind, c.major);
  const ok = fn(doc) as boolean;
  return { ok, major: c.major, issues: ok ? [] : ajvErrorsToIssues(fn.errors, file) };
}

// ---- template params schemas (authored by template authors, compiled on demand) ----

let paramsAjv: Ajv2020 | null = null;

function ajvForParams(): Ajv2020 {
  if (paramsAjv) return paramsAjv;
  const ajv = newAjv();
  // params schemas may $ref "https://reel-engine.local/schemas/v1/common.schema.json#/$defs/resolvedAsset"
  ajv.addSchema(loadSchema('v1/common.schema.json'));
  paramsAjv = ajv;
  return ajv;
}

/** Compiles a template's params schema; returns the compile error message instead of throwing. */
export function compileParamsSchema(schema: Record<string, unknown>): { fn: ValidateFunction | null; error: string | null } {
  try {
    return { fn: ajvForParams().compile(schema), error: null };
  } catch (e) {
    return { fn: null, error: (e as Error).message };
  }
}
