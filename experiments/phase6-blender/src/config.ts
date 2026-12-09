import fs from 'node:fs';
import path from 'node:path';
import { BlenderExperimentError } from './errors.js';

export interface ExperimentConfig {
  schema: 'reel.exp.blender/v1';
  profile: { width: number; height: number; fps: number; frames: { start: number; end: number } };
  ext: { blender: { engine: 'cycles' | 'eevee'; samples: number; denoise: boolean; seed: number; threads: number } };
}
export interface ConfigResult { config: ExperimentConfig | null; issues: string[] }
function obj(x: unknown): x is Record<string, any> { return typeof x === 'object' && x !== null && !Array.isArray(x); }
export function validateExperimentConfig(x: unknown): ConfigResult {
  const issues: string[] = [];
  if (!obj(x)) return { config: null, issues: ['config must be an object'] };
  if (x.schema !== 'reel.exp.blender/v1') issues.push('schema must be reel.exp.blender/v1');
  const p = x.profile;
  if (!obj(p)) issues.push('profile must be an object');
  else {
    for (const key of ['width', 'height'] as const) if (!Number.isInteger(p[key]) || p[key] <= 0 || p[key] % 2) issues.push(`profile.${key} must be a positive even integer`);
    if (![24,25,30,50,60].includes(p.fps)) issues.push('profile.fps must be one of 24, 25, 30, 50, 60');
    if (!obj(p.frames) || !Number.isInteger(p.frames.start) || !Number.isInteger(p.frames.end) || p.frames.start < 1 || p.frames.start > p.frames.end) issues.push('profile.frames.start must be <= profile.frames.end and both positive integers');
  }
  const b = obj(x.ext) ? x.ext.blender : undefined;
  if (!obj(b)) issues.push('ext.blender must be an object');
  else {
    if (!['cycles','eevee'].includes(b.engine)) issues.push('ext.blender.engine must be cycles or eevee');
    if (!Number.isInteger(b.samples) || b.samples < 1 || b.samples > 4096) issues.push('ext.blender.samples must be an integer from 1 to 4096');
    if (typeof b.denoise !== 'boolean') issues.push('ext.blender.denoise must be boolean');
    if (!Number.isInteger(b.seed) || b.seed < 0) issues.push('ext.blender.seed must be a non-negative integer');
    if (!Number.isInteger(b.threads) || b.threads < 0) issues.push('ext.blender.threads must be a non-negative integer');
  }
  return issues.length ? { config: null, issues } : { config: x as ExperimentConfig, issues };
}
export function loadExperimentConfig(file: string): ConfigResult {
  try { return validateExperimentConfig(JSON.parse(fs.readFileSync(file, 'utf8'))); }
  catch (e) { return { config: null, issues: [`cannot read/parse config: ${(e as Error).message}`] }; }
}
export function requireExperimentConfig(file: string): ExperimentConfig {
  const result = loadExperimentConfig(file);
  if (!result.config) throw new BlenderExperimentError('CONFIG_INVALID', result.issues.join('; '));
  return result.config;
}
export function resolveConfigFile(file: string): string { return path.resolve(file); }
