// Glue used by the CLI: config → template registry → resolve → stage. No rendering, no network, no LLM.
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { resolveProject, type ResolveResult } from '../scenes/resolver.js';
import { TemplateRegistry } from '../templates/registry.js';
import { writeStage, type StageManifest } from './stager.js';

export interface StageProjectOptions {
  /** Extra template roots searched after the engine's templates folder. */
  templateRoots?: string[];
  /** Stage folder; default <paths.build>/<project id>/stage. */
  out?: string;
}

export interface StageProjectResult {
  resolve: ResolveResult;
  stageDir: string | null;
  manifest: StageManifest | null;
}

/** A bare id (no path separator) refers to <paths.projects>/<id>. */
export function projectDirFor(cfg: EngineConfig, target: string): string {
  return /[\\/]/.test(target) || target === '.' ? path.resolve(target) : path.join(cfg.paths.projects, target);
}

export async function stageProject(cfg: EngineConfig, target: string, opts: StageProjectOptions = {}): Promise<StageProjectResult> {
  const templates = await TemplateRegistry.discover([...(opts.templateRoots ?? []), cfg.paths.templates]);
  const r = await resolveProject(projectDirFor(cfg, target), {
    templates,
    themesDir: cfg.paths.themes,
    preferCanvas2d: cfg.render.preferCanvas2d,
  });
  if (!r.ok || !r.resolved) return { resolve: r, stageDir: null, manifest: null };
  const stageDir = path.resolve(opts.out ?? path.join(cfg.paths.build, r.resolved.project.id, 'stage'));
  const manifest = writeStage(r, stageDir);
  return { resolve: r, stageDir, manifest };
}
