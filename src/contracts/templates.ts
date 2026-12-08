// Template registry: scans a templates folder (<dir>/<template-id>/template.json), validates each manifest,
// compiles its params schema, and checks its entry module and shipped assets.
import fs from 'node:fs';
import path from 'node:path';
import type { ValidateFunction } from 'ajv/dist/2020.js';
import { checkAssets } from './assets.js';
import { IssueList, type Issue } from './issues.js';
import { compileParamsSchema, validateDocument } from './registry.js';
import type { TemplateManifest } from './types.js';

export interface LoadedTemplate {
  manifest: TemplateManifest;
  dir: string;
  file: string;
  /** Compiled params validator; null when the manifest is invalid. */
  params: ValidateFunction | null;
  valid: boolean;
}

export interface TemplateRegistry {
  dir: string;
  templates: Map<string, LoadedTemplate>;
  /** Problems found while loading templates (reported only for templates a project uses, plus registry-level ones). */
  issuesById: Map<string, Issue[]>;
  registryIssues: Issue[];
}

function readJson(file: string, issues: IssueList): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    issues.error('JSON_PARSE', file, '', `cannot parse ${path.basename(file)}: ${(e as Error).message}`);
    return undefined;
  }
}

export async function loadTemplates(dir: string): Promise<TemplateRegistry> {
  const reg: TemplateRegistry = { dir, templates: new Map(), issuesById: new Map(), registryIssues: [] };
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    reg.registryIssues.push({ severity: 'error', code: 'TEMPLATES_DIR_MISSING', file: dir, pointer: '', message: `templates folder not found: ${dir}` });
    return reg;
  }
  for (const ent of entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const tdir = path.join(dir, ent.name);
    const file = path.join(tdir, 'template.json');
    if (!fs.existsSync(file)) continue;
    const issues = new IssueList();
    const doc = readJson(file, issues);
    if (doc === undefined) {
      reg.issuesById.set(ent.name, issues.items);
      continue;
    }
    const v = validateDocument(doc, 'template', file);
    issues.add(v.issues);
    const manifest = doc as TemplateManifest;
    const id = typeof manifest.id === 'string' ? manifest.id : ent.name;
    let params: ValidateFunction | null = null;
    if (v.ok) {
      if (manifest.id !== ent.name) issues.error('TEMPLATE_FOLDER_MISMATCH', file, '/id', `template id "${manifest.id}" must equal its folder name "${ent.name}"`);
      const entry = path.resolve(tdir, manifest.entry);
      if (!fs.existsSync(entry)) issues.error('TEMPLATE_ENTRY_MISSING', file, '/entry', `entry module not found: ${manifest.entry}`);
      if ('$id' in manifest.params) issues.error('TEMPLATE_PARAMS_ID', file, '/params/$id', 'params schema must not declare $id (it is compiled per template)');
      else {
        const c = compileParamsSchema(manifest.params as Record<string, unknown>);
        if (c.error) issues.error('TEMPLATE_PARAMS_SCHEMA', file, '/params', `params is not a valid JSON Schema: ${c.error}`);
        params = c.fn;
      }
      const d = manifest.duration;
      if (d.min !== undefined && d.max !== undefined && d.min > d.max) issues.error('TEMPLATE_DURATION', file, '/duration', 'duration.min is greater than duration.max');
      await checkAssets(manifest.assets ?? [], tdir, file, '/assets', issues);
    }
    if (reg.templates.has(id)) {
      reg.registryIssues.push({ severity: 'error', code: 'TEMPLATE_DUPLICATE', file, pointer: '/id', message: `template id "${id}" is declared by more than one folder` });
      continue;
    }
    reg.issuesById.set(id, issues.items);
    reg.templates.set(id, { manifest, dir: tdir, file, params, valid: issues.errors.length === 0 });
  }
  return reg;
}

