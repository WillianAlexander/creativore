// Scene Resolver: validated project + scenes + timeline → reel.resolved/v1.
// Resolves $bind/$asset (asset paths rewritten to stage paths), anchors → absolute seconds, cue times → scene-local,
// camera/transition defaults from the theme, and checks what only real times can reveal (empty or too-short scenes).
import fs from 'node:fs';
import path from 'node:path';
import { parseAnchor, type Anchor } from '../contracts/anchors.js';
import { resolveParams } from '../contracts/bind.js';
import { IssueList, ptr, type Issue } from '../contracts/issues.js';
import { ajvErrorsToIssues, schemaValidator } from '../contracts/registry.js';
import type { Asset, JsonObject, Project, Resolved, ResolvedScene, Scene, ScenesDoc, Timeline } from '../contracts/types.js';
import { validateProject, PROJECT_FILE, SCENES_FILE, type ValidationReport } from '../contracts/validate.js';
import type { LoadedTemplate } from '../contracts/templates.js';
import { loadTheme, type LoadedTheme } from '../themes/registry.js';
import { estimateTimeline } from '../timeline/estimate.js';
import type { TemplateRegistry } from '../templates/registry.js';

/** Stage-relative folders. The stager copies files to exactly these places. */
export const STAGE_PATHS = {
  project: 'project',
  templates: 'templates',
  themes: 'themes',
  data: 'data',
  runtime: 'runtime',
} as const;

export interface ResolveOptions {
  templates: TemplateRegistry;
  themesDir: string;
  /** A measured timeline (phase 3). Without it the timeline is estimated from text length. */
  timeline?: Timeline;
  preferCanvas2d?: boolean;
}

export interface ResolveResult {
  ok: boolean;
  issues: Issue[];
  validation: ValidationReport;
  projectDir: string;
  project?: Project;
  theme?: LoadedTheme;
  timeline?: Timeline;
  resolved?: Resolved;
  /** Templates the resolved scenes use, for the stager. */
  templates: LoadedTemplate[];
}

const MIN_SCENE = 0.05;
const round = (x: number): number => Math.round(x * 1000) / 1000;

function anchorTime(a: Anchor, section: { t0: number; t1: number }, lines: Map<string, { t0: number; t1: number }>): number {
  switch (a.kind) {
    case 'section-start': return section.t0 + a.offset;
    case 'section-end': return section.t1 + a.offset;
    case 'line-start': return lines.get(a.line!)!.t0 + a.offset;
    case 'line-end': return lines.get(a.line!)!.t1 + a.offset;
  }
}

function camera(scene: Scene): ResolvedScene['camera'] {
  const c = scene.camera ?? {};
  const focus = c.focus ?? { x: 0.5, y: 0.5 };
  const ease = (c.ease ?? 'smooth') as ResolvedScene['camera']['ease'];
  switch (c.move ?? 'static') {
    case 'push': return { zoom: c.zoom ?? [1, 1.08], focus, ease };
    case 'pull': return { zoom: c.zoom ?? [1.08, 1], focus, ease };
    case 'pan': {
      const z = c.zoom ?? [1.1, 1.1];
      const dx = 0.04;
      return { zoom: z, focus: { x: focus.x - dx, y: focus.y }, focusTo: { x: focus.x + dx, y: focus.y }, ease };
    }
    default: return { zoom: c.zoom ?? [1, 1], focus, ease };
  }
}

export async function resolveProject(projectDir: string, opts: ResolveOptions): Promise<ResolveResult> {
  const dir = path.resolve(projectDir);
  const validation = await validateProject(dir, { templatesDir: '', registry: opts.templates.raw, themesDir: opts.themesDir, preferCanvas2d: opts.preferCanvas2d ?? true });
  const issues = new IssueList();
  issues.add(validation.issues);
  const base: ResolveResult = { ok: false, issues: issues.items, validation, projectDir: dir, templates: [] };
  if (!validation.ok) return base;

  const project = JSON.parse(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8').replace(/^\uFEFF/, '')) as Project;
  const scenesDoc = JSON.parse(fs.readFileSync(path.join(dir, SCENES_FILE), 'utf8').replace(/^\uFEFF/, '')) as ScenesDoc;

  const theme = await loadTheme(opts.themesDir, project.theme);
  if (!theme) {
    // the validator only warns (themes are optional in v1 validation); running needs one
    issues.error('THEME_UNKNOWN', PROJECT_FILE, '/theme', `theme "${project.theme}" not found in ${opts.themesDir}`);
    return { ...base, issues: issues.items, project };
  }
  issues.add(theme.issues);
  if (!theme.valid) return { ...base, issues: issues.items, project, theme };

  const timeline = opts.timeline ?? estimateTimeline(project);
  const tv = schemaValidator('timeline', 1);
  if (!tv(timeline)) {
    issues.add(ajvErrorsToIssues(tv.errors, 'timeline.json', 'TIMELINE_INVALID'));
    return { ...base, issues: issues.items, project, theme };
  }
  if (timeline.project !== project.id) issues.error('TIMELINE_PROJECT', 'timeline.json', '/project', `timeline is for "${timeline.project}", not "${project.id}"`);
  const sectionTimes = new Map(timeline.sections.map(s => [s.id, s]));
  const lineTimes = new Map(timeline.lines.map(l => [l.id, l]));
  for (const s of project.sections) if (!sectionTimes.has(s.id)) issues.error('TIMELINE_SECTION', 'timeline.json', '/sections', `timeline has no section "${s.id}"`);
  for (const l of project.narration) if (!lineTimes.has(l.id)) issues.error('TIMELINE_LINE', 'timeline.json', '/lines', `timeline has no line "${l.id}"`);
  if (issues.errors.length) return { ...base, issues: issues.items, project, theme, timeline };

  // assets: ids → stage paths
  const stageAssets = new Map<string, Asset>();
  for (const a of project.assets ?? []) stageAssets.set(a.id, { ...a, path: `${STAGE_PATHS.project}/${a.path}` });

  const used = new Map<string, LoadedTemplate>();
  const scenes: ResolvedScene[] = [];
  // only assets the scenes reference reach the stage (music and effects belong to the audio pipeline)
  const referenced = new Set<string>();
  const transitionDefault = theme.manifest.motion?.transition ?? 0.5;
  scenesDoc.scenes.forEach((scene, i) => {
    const lookup = opts.templates.get(scene.template);
    if (!lookup.ok) {
      issues.error(lookup.code, SCENES_FILE, ptr('scenes', i, 'template'), lookup.message);
      return;
    }
    const t = lookup.template;
    used.set(t.manifest.id, t);
    const sec = sectionTimes.get(scene.section)!;
    const t0 = round(anchorTime(parseAnchor(scene.from ?? '@section.start')!, sec, lineTimes));
    const t1 = round(anchorTime(parseAnchor(scene.to ?? '@section.end')!, sec, lineTimes));
    if (t1 - t0 < MIN_SCENE) {
      issues.error('SCENE_EMPTY', SCENES_FILE, ptr('scenes', i), `scene "${scene.id}" resolves to ${t0}–${t1} s (no time); check anchor offsets`);
      return;
    }
    const d = t.manifest.duration;
    if (d.min !== undefined && t1 - t0 < d.min) issues.warn('SCENE_TOO_SHORT', SCENES_FILE, ptr('scenes', i), `scene "${scene.id}" lasts ${round(t1 - t0)} s; template "${t.manifest.id}" wants at least ${d.min} s`);
    if (d.max !== undefined && t1 - t0 > d.max) issues.warn('SCENE_TOO_LONG', SCENES_FILE, ptr('scenes', i), `scene "${scene.id}" lasts ${round(t1 - t0)} s; template "${t.manifest.id}" allows at most ${d.max} s`);
    if (d.fit === 'fixed' && Math.abs(t1 - t0 - (d.seconds ?? 0)) > 0.5) issues.warn('SCENE_FIXED_DURATION', SCENES_FILE, ptr('scenes', i), `template "${t.manifest.id}" is made for ${d.seconds} s; scene lasts ${round(t1 - t0)} s`);

    const r = resolveParams(scene.params ?? {}, project.content as JsonObject | undefined, stageAssets);
    for (const pr of r.problems) issues.error(pr.code, SCENES_FILE, ptr('scenes', i, 'params') + pr.pointer, pr.message);
    for (const a of r.assetRefs) referenced.add(a);
    const cues = (scene.cues ?? []).map(c => ({ t: round(anchorTime(parseAnchor(c.at)!, sec, lineTimes) - t0), action: c.action, ...(c.target ? { target: c.target } : {}) }));
    const tr = scene.transition ?? {};
    scenes.push({
      id: scene.id,
      section: scene.section,
      t0,
      t1,
      template: {
        id: t.manifest.id,
        version: t.manifest.version,
        kind: t.manifest.kind,
        api: t.manifest.api ?? 1,
        entry: `${STAGE_PATHS.templates}/${t.manifest.id}/${t.manifest.entry}`,
      },
      params: r.value,
      transition: {
        in: (tr.in ?? 'cut') as ResolvedScene['transition']['in'],
        out: (tr.out ?? 'cut') as ResolvedScene['transition']['out'],
        duration: tr.duration ?? transitionDefault,
      },
      camera: camera(scene),
      cues: cues.sort((a, b) => a.t - b.t),
      sfx: scene.sfx ?? 'auto',
    });
  });
  // Scenes may overlap or leave gaps once real times exist (large offsets); the runtime needs a strict sequence.
  for (let k = 1; k < scenes.length; k++) {
    const a = scenes[k - 1]!;
    const b = scenes[k]!;
    if (b.t0 < a.t1 - 1e-6) issues.error('SCENE_OVERLAP', SCENES_FILE, '/scenes', `scenes "${a.id}" (ends ${a.t1} s) and "${b.id}" (starts ${b.t0} s) overlap`);
    else if (b.t0 > a.t1 + 1e-6) issues.error('SCENE_GAP_TIME', SCENES_FILE, '/scenes', `${round(b.t0 - a.t1)} s gap between "${a.id}" and "${b.id}"`);
  }
  if (issues.errors.length) return { ...base, issues: issues.items, project, theme, timeline };

  const resolved: Resolved = {
    contract: 'reel.resolved/v1',
    project: { id: project.id, title: project.title, language: project.language },
    output: {
      width: project.output.width,
      height: project.output.height,
      fps: project.output.fps,
      burnInSubtitles: project.subtitles?.burnIn ?? true,
      maxSubtitleRows: project.subtitles?.maxRows ?? 2,
    },
    dur: timeline.dur,
    timelineSource: timeline.source,
    theme: { id: theme.manifest.id, version: theme.manifest.version, path: `${STAGE_PATHS.themes}/${theme.manifest.id}` },
    scenes,
    subtitles: timeline.subtitles,
    assets: [...stageAssets.values()].filter(a => referenced.has(a.id)).map(a => ({ id: a.id, type: a.type, path: a.path })),
  };
  const rv = schemaValidator('resolved', 1);
  if (!rv(resolved)) {
    // an engine bug, not a user error: report it loudly
    issues.add(ajvErrorsToIssues(rv.errors, 'resolved.json', 'RESOLVED_INVALID'));
    return { ...base, issues: issues.items, project, theme, timeline };
  }
  return { ok: true, issues: issues.items, validation, projectDir: dir, project, theme, timeline, resolved, templates: [...used.values()] };
}
