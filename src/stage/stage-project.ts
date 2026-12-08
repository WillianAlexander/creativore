// Glue used by the CLI: config → template registry → resolve → stage. No rendering, no network, no LLM.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import type { Issue } from '../contracts/issues.js';
import type { Project, Timeline } from '../contracts/types.js';
import { loadVoiceTimeline } from '../voice/pipeline.js';
import { resolveProject, type ResolveResult } from '../scenes/resolver.js';
import { TemplateRegistry } from '../templates/registry.js';
import { writeStage, type StageManifest } from './stager.js';

export interface StageProjectOptions {
  /** Extra template roots searched after the engine's templates folder. */
  templateRoots?: string[];
  /** Stage folder; default <paths.build>/<project id>/stage. */
  out?: string;
  /**
   * Which timeline drives the scenes: "auto" = the voice timeline when it is current, else the estimate (warning);
   * "voice" = require a current voice timeline; "estimate" = always estimate from text.
   */
  timing?: 'auto' | 'voice' | 'estimate';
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
  const dir = projectDirFor(cfg, target);
  const mode = opts.timing ?? 'auto';
  const timingIssues: Issue[] = [];
  let timeline: Timeline | undefined;
  if (mode !== 'estimate') {
    let p: Project | null = null;
    try {
      p = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8').replace(/^\uFEFF/, '')) as Project;
    } catch {
      p = null; // the resolver reports unreadable projects
    }
    if (p && typeof p.id === 'string' && Array.isArray(p.narration)) {
      const v = loadVoiceTimeline(cfg, p);
      if (v.timeline) timeline = v.timeline;
      else {
        const msg = v.reason === 'stale' ? 'the voice timeline is out of date with the narration (run reel voice)' : `no usable voice timeline (${v.reason}; run reel voice)`;
        timingIssues.push({ severity: mode === 'voice' ? 'error' : 'warning', code: v.reason === 'stale' ? 'VOICE_TIMELINE_STALE' : 'VOICE_TIMELINE_MISSING', file: 'timeline.json', pointer: '', message: mode === 'voice' ? msg : `${msg}; scenes use the text-length estimate` });
      }
    }
  }
  if (timingIssues.some(i => i.severity === 'error')) {
    const r = await resolveProject(dir, { templates, themesDir: cfg.paths.themes, preferCanvas2d: cfg.render.preferCanvas2d });
    return { resolve: { ...r, ok: false, resolved: undefined, issues: [...timingIssues, ...r.issues] }, stageDir: null, manifest: null };
  }
  const resolved = await resolveProject(dir, {
    templates,
    themesDir: cfg.paths.themes,
    preferCanvas2d: cfg.render.preferCanvas2d,
    ...(timeline ? { timeline } : {}),
  });
  const r = { ...resolved, issues: [...timingIssues, ...resolved.issues] };
  if (!r.ok || !r.resolved) return { resolve: r, stageDir: null, manifest: null };
  const stageDir = path.resolve(opts.out ?? path.join(cfg.paths.build, r.resolved.project.id, 'stage'));
  const manifest = writeStage(r, stageDir);
  return { resolve: r, stageDir, manifest };
}
