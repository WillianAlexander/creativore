import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { compileParamsSchema } from '../contracts/registry.js';

export const TEMPLATE_REGISTRY = {
  'reference-orbit': {
    version: 1,
    script: 'experiments/phase6-blender/blender/scene.py',
    sha256: 'f49dcb495e643c5753712ede6a2cf7c39f2429e72eabc6ef25c494d9d2a2a813',
    params: { type: 'object', additionalProperties: false, properties: {} },
  },
} as const;
const compiled = compileParamsSchema(TEMPLATE_REGISTRY['reference-orbit'].params);
if (!compiled.fn) throw new Error(`invalid reference-orbit params schema: ${compiled.error}`);
export interface TemplateEntry { version: number; script: string; sha256: string; params: Record<string, unknown> }
export type TemplateStatus = { status: 'available' | 'missing' | 'modified'; detail: string };
export function templateStatus(id: string, version: number, repoRoot: string): TemplateStatus {
  const template = (TEMPLATE_REGISTRY as Record<string, TemplateEntry>)[id];
  if (!template) return { status: 'missing', detail: `template "${id}" is not registered` };
  if (template.version !== version) return { status: 'missing', detail: `template "${id}" does not support version ${version}` };
  const file = path.join(repoRoot, template.script);
  let content: Buffer;
  try { content = fs.readFileSync(file); }
  catch { return { status: 'missing', detail: `template script is missing: ${file}` }; }
  const actual = crypto.createHash('sha256').update(content).digest('hex');
  if (actual !== template.sha256) return { status: 'modified', detail: `template script sha256 mismatch: expected ${template.sha256}, got ${actual}` };
  return { status: 'available', detail: `template "${id}@${version}" is available` };
}
export function validateTemplateParams(id: string, params: unknown): { ok: boolean; detail: string } {
  if (id !== 'reference-orbit') return { ok: false, detail: `template "${id}" is not registered` };
  if (!compiled.fn!(params)) return { ok: false, detail: 'template params do not match the closed params schema' };
  return { ok: true, detail: '' };
}
