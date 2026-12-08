// Template Registry: discovers templates in one or more roots (engine templates/, extra folders), registers more
// at runtime, and answers "which template satisfies this scene reference". Manifest checks come from phase 1
// (contracts/templates.ts); this layer adds multi-root discovery, lookup by version range and entry resolution.
import path from 'node:path';
import type { Issue } from '../contracts/issues.js';
import { parseTemplateRef, versionSatisfies } from '../contracts/semver-range.js';
import { loadTemplates, type LoadedTemplate, type TemplateRegistry as RegistryData } from '../contracts/templates.js';

export const TEMPLATE_API_VERSIONS = [1] as const;

export interface TemplateInfo {
  id: string;
  version: string;
  kind: string;
  api: number;
  title: string;
  dir: string;
  valid: boolean;
}

export type Lookup =
  | { ok: true; template: LoadedTemplate }
  | { ok: false; code: 'TEMPLATE_UNKNOWN' | 'TEMPLATE_INVALID' | 'TEMPLATE_VERSION' | 'TEMPLATE_API'; message: string };

export class TemplateRegistry {
  private readonly data: RegistryData;

  private constructor(data: RegistryData) {
    this.data = data;
  }

  /** Discovers templates in every root; the first root wins nothing: a duplicate id across roots is an error. */
  static async discover(roots: string[]): Promise<TemplateRegistry> {
    const reg = new TemplateRegistry({ dir: roots.map(r => path.resolve(r)).join(path.delimiter), templates: new Map(), issuesById: new Map(), registryIssues: [] });
    for (const root of roots) await reg.register(root);
    return reg;
  }

  /** Adds every template found in `root`. Returns the ids added. */
  async register(root: string): Promise<string[]> {
    const found = await loadTemplates(path.resolve(root));
    const added: string[] = [];
    for (const issue of found.registryIssues) this.data.registryIssues.push(issue);
    for (const [id, t] of found.templates) {
      const existing = this.data.templates.get(id);
      if (existing) {
        this.data.registryIssues.push({ severity: 'error', code: 'TEMPLATE_DUPLICATE', file: t.file, pointer: '/id', message: `template "${id}" is also defined in ${existing.file}` });
        continue;
      }
      this.data.templates.set(id, t);
      this.data.issuesById.set(id, found.issuesById.get(id) ?? []);
      added.push(id);
    }
    return added;
  }

  /** The registry in the shape the phase-1 validator consumes. */
  get raw(): RegistryData {
    return this.data;
  }

  get issues(): Issue[] {
    return this.data.registryIssues;
  }

  issuesOf(id: string): Issue[] {
    return this.data.issuesById.get(id) ?? [];
  }

  list(): TemplateInfo[] {
    return [...this.data.templates.values()]
      .map(t => ({ id: t.manifest.id, version: t.manifest.version, kind: t.manifest.kind, api: t.manifest.api ?? 1, title: t.manifest.title, dir: t.dir, valid: t.valid }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Resolves a scene reference such as "explainer.title@^1.0". */
  get(ref: string): Lookup {
    const { id, range } = parseTemplateRef(ref);
    const t = this.data.templates.get(id);
    if (!t) return { ok: false, code: 'TEMPLATE_UNKNOWN', message: `template "${id}" is not registered` };
    if (!t.valid) return { ok: false, code: 'TEMPLATE_INVALID', message: `template "${id}" has manifest errors` };
    if (range && !versionSatisfies(t.manifest.version, range)) {
      return { ok: false, code: 'TEMPLATE_VERSION', message: `template "${id}" is ${t.manifest.version}, not "@${range}"` };
    }
    const api = t.manifest.api ?? 1;
    if (!(TEMPLATE_API_VERSIONS as readonly number[]).includes(api)) {
      return { ok: false, code: 'TEMPLATE_API', message: `template "${id}" needs runtime API ${api}; this engine provides ${TEMPLATE_API_VERSIONS.join(', ')}` };
    }
    return { ok: true, template: t };
  }

  /** Absolute path of a template's entry module. */
  entryPath(t: LoadedTemplate): string {
    return path.resolve(t.dir, t.manifest.entry);
  }
}
