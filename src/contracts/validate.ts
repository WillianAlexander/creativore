// Project validation: contract + schema of project.json and scenes.json, then every cross-reference between
// project (sections, narration, content, assets), scenes (sections, anchors, tiling, bindings, cues) and templates.
// Read-only and deterministic: no network, no LLM, no rendering.
import fs from 'node:fs';
import path from 'node:path';
import { compareAnchors, canonicalAnchor, parseAnchor, type Anchor } from './anchors.js';
import { checkAssets } from './assets.js';
import { resolveParams } from './bind.js';
import { IssueList, ptr, type Issue } from './issues.js';
import { ajvErrorsToIssues, validateDocument } from './registry.js';
import { parseTemplateRef, versionSatisfies } from './semver-range.js';
import { loadTemplates, type LoadedTemplate, type TemplateRegistry } from './templates.js';
import type { Asset, JsonObject, Project, Scene, ScenesDoc } from './types.js';

export const PROJECT_FILE = 'project.json';
export const SCENES_FILE = 'scenes.json';

export interface ValidateOptions {
  templatesDir: string;
  /** When given, an unknown theme id is reported as a warning (theme contracts arrive in phase 2). */
  themesDir?: string;
  /** Warn about webgl/three templates (CPU-only production). */
  preferCanvas2d?: boolean;
  /** Pre-loaded registry (tests, batch validation). */
  registry?: TemplateRegistry;
}

export interface ValidationReport {
  ok: boolean;
  projectDir: string;
  project: { id: string | null; contract: string | null };
  scenes: { contract: string | null; count: number };
  templatesUsed: Array<{ id: string; version: string; kind: string }>;
  summary: { errors: number; warnings: number };
  issues: Issue[];
}

function readJson(dir: string, name: string, issues: IssueList): unknown {
  const file = path.join(dir, name);
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    issues.error('FILE_MISSING', name, '', `${name} not found in ${dir}`);
    return undefined;
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    issues.error('JSON_PARSE', name, '', `${name} is not valid JSON: ${(e as Error).message}`);
    return undefined;
  }
}

function report(dir: string, issues: IssueList, project: Partial<Project> | undefined, scenes: Partial<ScenesDoc> | undefined, used: LoadedTemplate[]): ValidationReport {
  const errors = issues.errors.length;
  return {
    ok: errors === 0,
    projectDir: dir,
    project: { id: typeof project?.id === 'string' ? project.id : null, contract: typeof project?.contract === 'string' ? project.contract : null },
    scenes: { contract: typeof scenes?.contract === 'string' ? scenes.contract : null, count: Array.isArray(scenes?.scenes) ? scenes.scenes.length : 0 },
    templatesUsed: used.map(t => ({ id: t.manifest.id, version: t.manifest.version, kind: t.manifest.kind })),
    summary: { errors, warnings: issues.warnings.length },
    issues: issues.items,
  };
}

function checkProjectRefs(p: Project, issues: IssueList, assets: Map<string, Asset>): void {
  const F = PROJECT_FILE;
  const sectionIds = new Set<string>();
  p.sections.forEach((s, i) => {
    if (sectionIds.has(s.id)) issues.error('SECTION_DUPLICATE', F, ptr('sections', i, 'id'), `section id "${s.id}" is repeated`);
    sectionIds.add(s.id);
  });
  const lineIds = new Set<string>();
  const linesPerSection = new Map<string, number>();
  let lastSectionIndex = -1;
  const order = new Map(p.sections.map((s, i) => [s.id, i]));
  p.narration.forEach((l, i) => {
    if (lineIds.has(l.id)) issues.error('LINE_DUPLICATE', F, ptr('narration', i, 'id'), `narration id "${l.id}" is repeated`);
    lineIds.add(l.id);
    if (!sectionIds.has(l.section)) {
      issues.error('SECTION_UNKNOWN', F, ptr('narration', i, 'section'), `section "${l.section}" is not declared in sections`);
      return;
    }
    linesPerSection.set(l.section, (linesPerSection.get(l.section) ?? 0) + 1);
    const si = order.get(l.section)!;
    if (si < lastSectionIndex) issues.error('NARRATION_ORDER', F, ptr('narration', i, 'section'), `line "${l.id}" belongs to section "${l.section}", which comes before the previous line's section; narration must follow the section order`);
    lastSectionIndex = Math.max(lastSectionIndex, si);
    if (p.voice.provider === 'file') {
      if (!l.file) issues.error('LINE_FILE_MISSING', F, ptr('narration', i), `voice.provider is "file": line "${l.id}" needs "file" (an audio asset id)`);
      else if (!assets.has(l.file)) issues.error('ASSET_UNKNOWN', F, ptr('narration', i, 'file'), `asset "${l.file}" is not declared in assets`);
      else if (assets.get(l.file)!.type !== 'audio') issues.error('ASSET_TYPE', F, ptr('narration', i, 'file'), `asset "${l.file}" must be of type audio`);
    } else if (l.file) {
      issues.warn('LINE_FILE_IGNORED', F, ptr('narration', i, 'file'), `"file" is ignored because voice.provider is "${p.voice.provider}"`);
    }
  });
  p.sections.forEach((s, i) => {
    const n = linesPerSection.get(s.id) ?? 0;
    if (n === 0 && s.duration === undefined) issues.error('SECTION_EMPTY', F, ptr('sections', i), `section "${s.id}" has no narration; give it a "duration" (silent section) or add lines`);
    if (n > 0 && s.duration !== undefined) issues.warn('SECTION_DURATION_IGNORED', F, ptr('sections', i, 'duration'), `section "${s.id}" has narration; its length comes from the voice and "duration" is ignored`);
  });
  const t = p.timing;
  if (t?.targetDuration !== undefined && t.tolerance !== undefined && t.tolerance >= t.targetDuration) {
    issues.warn('TIMING_TOLERANCE', F, '/timing/tolerance', 'tolerance is not smaller than targetDuration');
  }
}

function resolveTemplate(scene: Scene, i: number, reg: TemplateRegistry, project: Project, issues: IssueList, preferCanvas2d: boolean): LoadedTemplate | null {
  const F = SCENES_FILE;
  const ref = parseTemplateRef(scene.template);
  const t = reg.templates.get(ref.id);
  if (!t) {
    issues.error('TEMPLATE_UNKNOWN', F, ptr('scenes', i, 'template'), `template "${ref.id}" not found in ${reg.dir}`);
    return null;
  }
  if (!t.valid) {
    issues.error('TEMPLATE_INVALID', F, ptr('scenes', i, 'template'), `template "${ref.id}" has errors in ${t.file} (listed below)`);
    return null;
  }
  if (ref.range && !versionSatisfies(t.manifest.version, ref.range)) {
    issues.error('TEMPLATE_VERSION', F, ptr('scenes', i, 'template'), `template "${ref.id}" is version ${t.manifest.version}, which does not satisfy "@${ref.range}"`);
  }
  if (!t.manifest.themes.includes('*') && !t.manifest.themes.includes(project.theme)) {
    issues.error('TEMPLATE_THEME', F, ptr('scenes', i, 'template'), `template "${ref.id}" supports themes ${JSON.stringify(t.manifest.themes)}, not "${project.theme}"`);
  }
  if (preferCanvas2d && t.manifest.kind !== 'canvas2d') {
    issues.warn('TEMPLATE_NOT_CPU', F, ptr('scenes', i, 'template'), `template "${ref.id}" is ${t.manifest.kind}; on a CPU-only server it renders slowly (canvas2d preferred)`);
  }
  return t;
}

interface SectionInfo {
  lineIndex: Map<string, number>;
  silent: boolean;
}

function checkAnchor(text: string, scene: Scene, pointer: string, lineSection: Map<string, string>, info: SectionInfo | undefined, issues: IssueList): Anchor | null {
  const a = parseAnchor(text);
  if (!a) {
    issues.error('ANCHOR_INVALID', SCENES_FILE, pointer, `"${text}" is not an anchor`);
    return null;
  }
  if (a.line !== null) {
    const owner = lineSection.get(a.line);
    if (owner === undefined) {
      issues.error('ANCHOR_UNKNOWN_LINE', SCENES_FILE, pointer, `narration line "${a.line}" does not exist`);
      return null;
    }
    if (owner !== scene.section) {
      issues.error('ANCHOR_OTHER_SECTION', SCENES_FILE, pointer, `line "${a.line}" belongs to section "${owner}", not to the scene's section "${scene.section}"`);
      return null;
    }
  }
  if (info?.silent && a.line !== null) {
    issues.error('ANCHOR_SILENT_SECTION', SCENES_FILE, pointer, `section "${scene.section}" has no narration; use @section.start/@section.end`);
    return null;
  }
  return a;
}

function checkScenes(p: Project, s: ScenesDoc, reg: TemplateRegistry, assets: Map<string, Asset>, declared: ReadonlySet<string>, issues: IssueList, preferCanvas2d: boolean): LoadedTemplate[] {
  const F = SCENES_FILE;
  const used = new Map<string, LoadedTemplate>();
  if (s.project !== p.id) issues.error('PROJECT_MISMATCH', F, '/project', `scenes.json is for project "${s.project}", but project.json id is "${p.id}"`);

  const sectionIds = new Set(p.sections.map(x => x.id));
  const lineSection = new Map(p.narration.map(l => [l.id, l.section]));
  const sections = new Map<string, SectionInfo>();
  for (const sec of p.sections) {
    const lines = p.narration.filter(l => l.section === sec.id);
    sections.set(sec.id, { lineIndex: new Map(lines.map((l, k) => [l.id, k])), silent: lines.length === 0 });
  }

  const sceneIds = new Set<string>();
  const bySection = new Map<string, Array<{ i: number; from: Anchor | null; to: Anchor | null; scene: Scene }>>();
  let lastSection = -1;
  const closed = new Set<string>();
  const sectionOrder = new Map(p.sections.map((x, k) => [x.id, k]));

  s.scenes.forEach((scene, i) => {
    if (sceneIds.has(scene.id)) issues.error('SCENE_DUPLICATE', F, ptr('scenes', i, 'id'), `scene id "${scene.id}" is repeated`);
    sceneIds.add(scene.id);
    if (!sectionIds.has(scene.section)) {
      issues.error('SECTION_UNKNOWN', F, ptr('scenes', i, 'section'), `section "${scene.section}" is not declared in project.json`);
      return;
    }
    const k = sectionOrder.get(scene.section)!;
    if (closed.has(scene.section)) issues.error('SECTION_SCENES_SPLIT', F, ptr('scenes', i, 'section'), `scenes of section "${scene.section}" must be consecutive`);
    else if (k < lastSection) issues.error('SECTION_ORDER', F, ptr('scenes', i, 'section'), `section "${scene.section}" comes before the previous scene's section in project.json`);
    if (k !== lastSection && lastSection >= 0) closed.add(p.sections[lastSection]!.id);
    lastSection = Math.max(lastSection, k);

    const info = sections.get(scene.section);
    const from = checkAnchor(scene.from ?? '@section.start', scene, ptr('scenes', i, 'from'), lineSection, info, issues);
    const to = checkAnchor(scene.to ?? '@section.end', scene, ptr('scenes', i, 'to'), lineSection, info, issues);
    if (from && to && info && compareAnchors(from, to, info.lineIndex) >= 0) {
      issues.error('ANCHOR_ORDER', F, ptr('scenes', i), `scene "${scene.id}" must end after it starts ("${scene.from ?? '@section.start'}" → "${scene.to ?? '@section.end'}")`);
    }
    const list = bySection.get(scene.section) ?? [];
    list.push({ i, from, to, scene });
    bySection.set(scene.section, list);

    const t = resolveTemplate(scene, i, reg, p, issues, preferCanvas2d);
    for (const [c, cue] of (scene.cues ?? []).entries()) {
      const a = checkAnchor(cue.at, scene, ptr('scenes', i, 'cues', c, 'at'), lineSection, info, issues);
      if (a && from && to && info && (compareAnchors(a, from, info.lineIndex) < 0 || compareAnchors(a, to, info.lineIndex) > 0)) {
        issues.error('CUE_OUTSIDE_SCENE', F, ptr('scenes', i, 'cues', c, 'at'), `cue "${cue.at}" is outside scene "${scene.id}"`);
      }
      if (t && !(t.manifest.cues ?? []).includes(cue.action)) {
        issues.error('CUE_UNKNOWN_ACTION', F, ptr('scenes', i, 'cues', c, 'action'), `template "${t.manifest.id}" has no cue action "${cue.action}" (it has ${JSON.stringify(t.manifest.cues ?? [])})`);
      }
    }
    if (t && Array.isArray(scene.sfx)) {
      for (const [e, ev] of scene.sfx.entries()) {
        if (!(t.manifest.emits ?? []).includes(ev)) issues.warn('SFX_UNKNOWN', F, ptr('scenes', i, 'sfx', e), `template "${t.manifest.id}" never emits "${ev}"`);
      }
    }
    if (!t) return;
    used.set(t.manifest.id, t);
    const r = resolveParams(scene.params ?? {}, p.content as JsonObject | undefined, assets, declared);
    for (const pr of r.problems) issues.error(pr.code, F, ptr('scenes', i, 'params') + pr.pointer, pr.message);
    if (r.problems.length === 0 && t.params && !t.params(r.value)) {
      issues.add(ajvErrorsToIssues(t.params.errors, F, 'PARAMS_INVALID', ptr('scenes', i, 'params')));
    }
  });

  // Scenes of a section must tile it: first from @section.start, each "to" equals the next "from", last to @section.end.
  for (const sec of p.sections) {
    const list = bySection.get(sec.id);
    if (!list || list.length === 0) {
      issues.error('SECTION_NO_SCENE', F, '/scenes', `section "${sec.id}" has no scene`);
      continue;
    }
    const first = list[0]!;
    const last = list[list.length - 1]!;
    if (first.from && canonicalAnchor(first.from) !== '@section.start') {
      issues.error('SCENE_GAP', F, ptr('scenes', first.i, 'from'), `first scene of section "${sec.id}" must start at @section.start`);
    }
    if (last.to && canonicalAnchor(last.to) !== '@section.end') {
      issues.error('SCENE_GAP', F, ptr('scenes', last.i, 'to'), `last scene of section "${sec.id}" must end at @section.end`);
    }
    for (let k = 0; k + 1 < list.length; k++) {
      const a = list[k]!;
      const b = list[k + 1]!;
      if (a.to && b.from && canonicalAnchor(a.to) !== canonicalAnchor(b.from)) {
        issues.error('SCENE_GAP', F, ptr('scenes', b.i, 'from'), `scene "${b.scene.id}" must start where "${a.scene.id}" ends (${canonicalAnchor(a.to)})`);
      }
    }
  }
  return [...used.values()];
}

export async function validateProject(projectDir: string, opts: ValidateOptions): Promise<ValidationReport> {
  const dir = path.resolve(projectDir);
  const issues = new IssueList();
  const projectDoc = readJson(dir, PROJECT_FILE, issues);
  const scenesDoc = readJson(dir, SCENES_FILE, issues);
  const pv = projectDoc === undefined ? null : validateDocument(projectDoc, 'project', PROJECT_FILE);
  const sv = scenesDoc === undefined ? null : validateDocument(scenesDoc, 'scenes', SCENES_FILE);
  if (pv) issues.add(pv.issues);
  if (sv) issues.add(sv.issues);
  const project = projectDoc as Project | undefined;
  const scenes = scenesDoc as ScenesDoc | undefined;
  if (!pv?.ok) return report(dir, issues, project, scenes, []);

  const assets = new Map((project!.assets ?? []).map(a => [a.id, a]));
  const usable = await checkAssets(project!.assets ?? [], dir, PROJECT_FILE, '/assets', issues);
  for (const id of assets.keys()) if (!usable.has(id)) assets.delete(id);
  checkProjectRefs(project!, issues, new Map((project!.assets ?? []).map(a => [a.id, a])));
  if (opts.themesDir && !fs.existsSync(path.join(opts.themesDir, project!.theme))) {
    issues.warn('THEME_UNKNOWN', PROJECT_FILE, '/theme', `theme "${project!.theme}" not found in ${opts.themesDir}`);
  }
  if (!sv?.ok) return report(dir, issues, project, scenes, []);

  const reg = opts.registry ?? (await loadTemplates(opts.templatesDir));
  issues.add(reg.registryIssues);
  const declared = new Set((project!.assets ?? []).map(a => a.id));
  const used = checkScenes(project!, scenes!, reg, assets, declared, issues, opts.preferCanvas2d ?? true);
  // Template manifest problems, only for templates the project references.
  const referenced = new Set(scenes!.scenes.map(s => parseTemplateRef(s.template).id));
  for (const id of referenced) issues.add(reg.issuesById.get(id) ?? []);
  return report(dir, issues, project, scenes, used);
}
