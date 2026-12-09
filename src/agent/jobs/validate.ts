import { validateDocument } from '../../contracts/registry.js';
import type { Issue } from '../../contracts/issues.js';
import type { AgentConfig } from '../config.js';
import { TEMPLATE_REGISTRY, templateStatus, validateTemplateParams } from '../templates.js';

function object(value: unknown): Record<string, any> { return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, any> : {}; }
function issue(issues: Issue[], code: string, file: string, pointer: string, message: string): void { issues.push({ severity: 'error', code, file, pointer, message }); }
export function validateJob(doc: unknown, cfg: AgentConfig, repoRoot: string, file: string): { ok: boolean; issues: Issue[] } {
  const schema = validateDocument(doc, 'agentjob', file);
  const issues: Issue[] = schema.issues.map(i => i.pointer === '/id' ? { ...i, code: 'JOB_INVALID' } : i);
  if (!schema.ok && typeof doc !== 'object' || doc === null || Array.isArray(doc)) return { ok: false, issues };
  const job = object(doc); const scene = object(job.scene); const profile = object(job.profile); const frames = object(profile.frames);
  const engine = object(object(job.ext).blender).engine;
  if (typeof job.id === 'string' && !/^[a-z][a-z0-9-]{0,63}$/.test(job.id)) issue(issues, 'JOB_INVALID', file, '/id', 'id must be a lowercase slug without path separators or traversal segments');
  const template = templateStatus(scene.template, scene.version, repoRoot);
  if (template.status === 'missing') {
    const known = Object.hasOwn(TEMPLATE_REGISTRY, scene.template);
    issue(issues, known ? 'JOB_TEMPLATE_VERSION' : 'JOB_TEMPLATE_UNKNOWN', file, known ? '/scene/version' : '/scene/template', template.detail);
  }
  if (template.status === 'modified') issue(issues, 'JOB_TEMPLATE_MODIFIED', file, '/scene/template', template.detail);
  if (template.status === 'available') {
    const params = validateTemplateParams(scene.template, scene.params);
    if (!params.ok) issue(issues, 'JOB_PARAMS', file, '/scene/params', params.detail);
  }
  if (typeof engine === 'string' && !cfg.allowedEngines.includes(engine as 'cycles' | 'eevee')) issue(issues, 'JOB_ENGINE_NOT_ALLOWED', file, '/ext/blender/engine', `engine "${engine}" is not allowed by agent configuration`);
  const limits = object(job.limits); const blender = object(object(job.ext).blender);
  for (const [field, maximum] of [['timeoutSec', cfg.limits.maxTimeoutSec], ['maxOutputMb', cfg.limits.maxOutputMb]] as const) {
    if (typeof limits[field] === 'number' && limits[field] > maximum) issue(issues, 'JOB_LIMIT_EXCEEDED', file, `/limits/${field}`, `${field} exceeds agent maximum ${maximum}`);
  }
  if (typeof blender.samples === 'number' && blender.samples > cfg.limits.maxSamples) issue(issues, 'JOB_LIMIT_EXCEEDED', file, '/ext/blender/samples', `samples exceeds agent maximum ${cfg.limits.maxSamples}`);
  if (Number.isInteger(frames.start) && Number.isInteger(frames.end)) {
    if (frames.end < frames.start) issue(issues, 'JOB_FRAMES', file, '/profile/frames/end', 'frames.end must be greater than or equal to frames.start');
    else if (frames.end - frames.start + 1 > cfg.limits.maxFrames) issue(issues, 'JOB_FRAMES', file, '/profile/frames/end', `frame count exceeds agent maximum ${cfg.limits.maxFrames}`);
  }
  for (const [field, maximum] of [['width', cfg.limits.maxWidth], ['height', cfg.limits.maxHeight]] as const) {
    if (typeof profile[field] === 'number' && profile[field] > maximum) issue(issues, 'JOB_SIZE', file, `/profile/${field}`, `${field} exceeds agent maximum ${maximum}`);
  }
  return { ok: issues.length === 0, issues };
}
