import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../contracts/registry.js';
import { AgentError } from './errors.js';

export interface AgentConfig {
  contract: 'reel.agentconfig/v1'; home: string | null;
  blender: { path: string | null; requires: string };
  limits: { maxTimeoutSec: number; maxFrames: number; maxOutputMb: number; maxWidth: number; maxHeight: number; maxSamples: number };
  allowedEngines: Array<'cycles' | 'eevee'>;
  verify: { backendTimeoutSec: number; eeveeTimeoutSec: number; listTimeoutSec: number };
  coordinator?: { lockWaitMs: number; maxManifestBytes: number };
  executor: { threads: number; stallSec: number; pollMs: number; keepWorkOnSuccess: boolean; monitorRam: boolean };
}
type Json = Record<string, unknown>;
function isObject(value: unknown): value is Json { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function merge(base: Json, override: Json): Json {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) result[key] = isObject(value) && isObject(result[key]) ? merge(result[key] as Json, value) : value;
  return result;
}
function read(file: string, required: boolean): Json {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { if (!required && (e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw new AgentError(required ? 'CONFIG_NOT_FOUND' : 'CONFIG_INVALID', `cannot read ${file}: ${(e as Error).message}`); }
  try { const doc: unknown = JSON.parse(text); if (!isObject(doc)) throw new Error('top level must be an object'); return doc; }
  catch (e) { throw new AgentError('CONFIG_INVALID', `${file} is not valid JSON: ${(e as Error).message}`); }
}
export function loadAgentConfig(options: { repoRoot: string; env?: NodeJS.ProcessEnv; platform?: string }): AgentConfig {
  const { repoRoot, env = process.env, platform = process.platform } = options;
  const file = path.join(repoRoot, 'agent.config.json');
  let merged = read(file, true);
  const localFile = path.join(repoRoot, 'agent.local.json');
  if (fs.existsSync(localFile)) {
    const local = read(localFile, false);
    const { win32: _win, linux: _linux, darwin: _darwin, ...common } = local;
    merged = merge(merged, common);
    const osSection = local[platform];
    if (isObject(osSection)) merged = merge(merged, osSection);
  }
  const coordinator = isObject(merged.coordinator) ? merged.coordinator : {};
  merged.coordinator = { lockWaitMs: 5000, maxManifestBytes: 1048576, ...coordinator };
  const executor = isObject(merged.executor) ? merged.executor : {};
  merged.executor = { threads: 0, stallSec: 900, pollMs: 1000, keepWorkOnSuccess: false, monitorRam: false, ...executor };
  if (env.REEL_AGENT_HOME) merged.home = env.REEL_AGENT_HOME;
  if (env.REEL_AGENT_BLENDER) {
    if (!isObject(merged.blender)) merged.blender = {};
    merged.blender = { ...(merged.blender as Json), path: env.REEL_AGENT_BLENDER };
  }
  const result = validateDocument(merged, 'agentconfig', file);
  if (!result.ok) throw new AgentError('CONFIG_INVALID', `${file}: ${result.issues.map(i => `${i.pointer || '/'} ${i.message}`).join('; ')}`);
  return merged as unknown as AgentConfig;
}
