// The production stages: thin wrappers that give phases 1–4 and the packaging steps an identity and a list of
// deterministic outputs for the orchestrator. No stage re-implements phase logic.
//
//   prepare: validate → voice → stage            run: render ← stage, audio ← voice, mux, qc, finalize
//
// Outputs recorded for each stage are deterministic files only (no timings or cache flags), so a stage that reruns
// and writes the same bytes does not invalidate the stages after it.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { planAudio, runAudio, type AudioReport } from '../audio/pipeline.js';
import type { EngineConfig } from '../config/config.js';
import type { Project } from '../contracts/types.js';
import { validateProject } from '../contracts/validate.js';
import { checkChromium } from '../doctor/checks.js';
import { detectLemo, readGitCommit } from '../lemo/detect.js';
import { ffmpegVersion } from '../audio/master.js';
import { finalQc } from '../package/qc.js';
import { muxMp4, defaultProfile, type OutputProfile } from '../package/mux.js';
import { LemoRenderer } from '../render/lemo.js';
import { probeMedia } from '../render/probe.js';
import { sampleTimes } from '../render/samples.js';
import { resolveProject } from '../scenes/resolver.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { EngineError } from '../shared/errors.js';
import { stageProject } from '../stage/stage-project.js';
import { TemplateRegistry } from '../templates/registry.js';
import { narrationHash } from '../timeline/service.js';
import { CACHE_KEY_VERSION, loadVoiceTimeline, runVoice, voiceDirFor } from '../voice/pipeline.js';
import { identifyVoiceReuse, type IdentifiedVoiceReuse } from '../voice/reuse.js';
import type { StageContext, StageDef } from './orchestrator.js';

export interface ProductionPaths {
  project: string;
  build: string;
  stage: string;
  render: string;
  audio: string;
  pkg: string;
  qc: string;
  production: string;
  out: string;
}

export function productionPaths(cfg: EngineConfig, projectDir: string, id: string): ProductionPaths {
  const build = path.join(cfg.paths.build, id);
  return {
    project: projectDir, build,
    stage: path.join(build, 'stage'), render: path.join(build, 'render'), audio: path.join(build, 'audio'),
    pkg: path.join(build, 'package'), qc: path.join(build, 'qc'), production: path.join(build, 'production'),
    out: path.join(cfg.paths.out, id),
  };
}

const sha = (x: unknown): string => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');

function fileSha(f: string): string | null {
  return fs.existsSync(f) ? createHash('sha256').update(fs.readFileSync(f)).digest('hex') : null;
}

/** sha256 of every file under a folder (paths + contents), stable across OSes. */
function treeSha(dir: string): string | null {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath, e.name));
  return sha(files.map(f => [path.relative(dir, f).split(path.sep).join('/'), fileSha(f)]).sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
}

/**
 * Content hashes of the assets that reach the stage (`resolved.assets`: the ones the scenes reference), by id.
 * The resolved scenes only carry paths, so without this, new bytes at the same paths would leave the stage "up to date".
 */
export function stagedAssetHashes(projectDir: string, assets: readonly { id: string; path: string }[] | undefined, resolved: unknown): [string, string | null][] {
  const staged = (resolved as { assets?: { id: string }[] } | null)?.assets ?? [];
  const byId = new Map((assets ?? []).map(a => [a.id, a.path]));
  return staged.map(a => [a.id, byId.has(a.id) ? fileSha(path.join(projectDir, byId.get(a.id)!)) : null]);
}

function readProject(dir: string): Project {
  return JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8').replace(/^\uFEFF/, '')) as Project;
}

function writeJson(file: string, value: unknown): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return file;
}

export interface StageSettings {
  profile: OutputProfile;
  workers?: number;
  frameEvery: number;
  posterAt: number;
  afterChange: number;
  minPsnr: number;
  loudnessTolerance: number;
}

export function stageSettings(cfg: EngineConfig): StageSettings {
  const o = cfg.output as Partial<OutputProfile>;
  const r = cfg.render;
  return {
    profile: defaultProfile(o),
    ...(cfg.render.workers === 'auto' ? {} : { workers: cfg.render.workers }),
    frameEvery: r.frameEvery ?? 5,
    posterAt: r.posterAt ?? 0.4,
    afterChange: 0.6,
    minPsnr: 30,
    loudnessTolerance: 0.5,
  };
}

/** Tool versions, computed once per process. */
let toolCache: { ffmpeg: string; lemo: string | null; chromium: string | null } | null = null;
async function tools(cfg: EngineConfig): Promise<{ ffmpeg: string; lemo: string | null; chromium: string | null }> {
  if (!toolCache) {
    const lemo = detectLemo(cfg.lemo.path);
    const ch = await checkChromium(cfg, lemo);
    toolCache = { ffmpeg: await ffmpegVersion(cfg), lemo: readGitCommit(cfg.lemo.path)?.sha ?? null, chromium: (ch.data?.expectedRevision as string | undefined) ?? null };
  }
  return toolCache;
}

export function buildStages(cfg: EngineConfig, projectDir: string): { stages: StageDef[]; paths: ProductionPaths; project: Project } {
  const project = readProject(projectDir);
  const P = productionPaths(cfg, projectDir, project.id);
  const S = stageSettings(cfg);
  const proj = (): Project => readProject(projectDir);
  const lang = (p: Project): string => p.language.toLowerCase().split('-')[0]!;
  const srtOf = (p: Project): string => path.join(voiceDirFor(cfg, p.id), `subtitles_${lang(p)}.srt`);

  const validate: StageDef = {
    id: 'validate', version: 1, deps: [], phase: 'prepare',
    async identity() {
      const p = proj();
      return {
        inputs: { project: fileSha(path.join(projectDir, 'project.json')), scenes: fileSha(path.join(projectDir, 'scenes.json')), assets: (p.assets ?? []).map(a => [a.id, fileSha(path.join(projectDir, a.path))]) },
        config: { preferCanvas2d: cfg.render.preferCanvas2d },
        tools: { engine: ENGINE_VERSION, templates: treeSha(cfg.paths.templates), themes: treeSha(cfg.paths.themes) },
      };
    },
    async run() {
      const templates = await TemplateRegistry.discover([cfg.paths.templates]);
      const r = await validateProject(projectDir, { templatesDir: cfg.paths.templates, registry: templates.raw, themesDir: cfg.paths.themes, preferCanvas2d: cfg.render.preferCanvas2d });
      const report = { contract: 'reel.validation/v1', ok: r.ok, project: r.project, summary: r.summary, issues: r.issues.map(i => ({ ...i })) };
      const file = writeJson(path.join(P.production, 'validate.json'), { ...report, projectDir: undefined });
      if (!r.ok) throw new EngineError('STAGE_FAILED', `validation failed: ${r.issues.filter(i => i.severity === 'error').map(i => i.code).join(', ')}`);
      return { outputs: [file], meta: { warnings: r.summary.warnings } };
    },
  };

  // The orchestrator hands this exact context from identity() to run().
  const identifiedVoice = new WeakMap<StageContext, IdentifiedVoiceReuse | null>();
  const voice: StageDef = {
    id: 'voice', version: 1, deps: ['validate'], phase: 'prepare',
    async identity(ctx) {
      const p = proj();
      const recordings = p.voice.provider === 'file' ? p.narration.map(l => [l.id, l.file ? fileSha(path.join(projectDir, (p.assets ?? []).find(a => a.id === l.file)?.path ?? '')) : null]) : [];
      const snapshot = await identifyVoiceReuse(cfg, projectDir, p);
      const reuse = snapshot?.identity;
      identifiedVoice.set(ctx, snapshot ? Object.freeze({ snapshot, expected: snapshot.identity }) : null);
      return {
        inputs: { narration: narrationHash(p), voice: p.voice, recordings, ...(reuse ? { reuse } : {}) },
        config: { defaultVoices: cfg.voice.defaultVoices, whisperModel: cfg.voice.whisperModel },
        tools: { lemo: (await tools(cfg)).lemo, cacheKey: CACHE_KEY_VERSION, python: cfg.lemo.python.split(/[\\/]/).slice(-3).join('/') },
      };
    },
    async run(ctx) {
      const identifiedReuse = identifiedVoice.get(ctx);
      identifiedVoice.delete(ctx);
      if (identifiedReuse === undefined) throw new EngineError('STAGE_FAILED', 'voice stage execution was not identified');
      const r = await runVoice(cfg, projectDir, { identifiedReuse });
      if (!r.ok) throw new EngineError('STAGE_FAILED', `voice failed: ${r.issues.filter(i => i.severity === 'error').map(i => `${i.code} ${i.message}`).join('; ')}`);
      if (r.reuseIdentity !== identifiedReuse?.expected) throw new EngineError('STAGE_FAILED', 'voice output provenance differs from the identified stage');
      const vd = voiceDirFor(cfg, r.project!);
      const reuseOutputs = r.reuseEvidence ? [path.join(vd, 'voice.json'), r.reuseEvidence] : [];
      return {
        outputs: [path.join(vd, 'current'), path.join(vd, 'timeline.json'), r.srt!, ...reuseOutputs],
        meta: { stats: r.stats, warnings: r.issues.filter(i => i.severity === 'warning').map(i => i.code), ...(r.reuseEvidence ? { reuse: 'verified', reuseIdentity: r.reuseIdentity } : {}) },
      };
    },
  };

  const stage: StageDef = {
    id: 'stage', version: 1, deps: ['voice'], phase: 'prepare',
    async identity() {
      // what the visual stage will contain: the resolved scenes (times from the voice timeline), the bytes of the
      // assets they reference, templates, theme
      const p = proj();
      const vt = loadVoiceTimeline(cfg, p);
      const templates = await TemplateRegistry.discover([cfg.paths.templates]);
      const r = vt.timeline ? await resolveProject(projectDir, { templates, themesDir: cfg.paths.themes, timeline: vt.timeline }) : null;
      return {
        inputs: { resolved: r?.resolved ?? null, ok: r?.ok ?? false, assets: stagedAssetHashes(projectDir, p.assets, r?.resolved ?? null) },
        config: {},
        tools: { engine: ENGINE_VERSION, templates: (r?.templates ?? []).map(t => [t.manifest.id, treeSha(t.dir)]), theme: r?.theme ? treeSha(r.theme.dir) : null },
      };
    },
    async run() {
      const st = await stageProject(cfg, projectDir, { timing: 'voice', out: P.stage });
      if (!st.resolve.ok || !st.stageDir) throw new EngineError('STAGE_FAILED', `stage failed: ${st.resolve.issues.filter(i => i.severity === 'error').map(i => `${i.code} ${i.message}`).join('; ')}`);
      return { outputs: [P.stage], meta: { dur: st.resolve.resolved!.dur, scenes: st.resolve.resolved!.scenes.length } };
    },
  };

  const render: StageDef = {
    id: 'render', version: 2, deps: ['stage'], phase: 'run',
    async identity() {
      const p = proj();
      const t = await tools(cfg);
      return {
        inputs: {},
        config: { fps: p.output.fps, size: [p.output.width, p.output.height], frameEvery: S.frameEvery, posterAt: S.posterAt, afterChange: S.afterChange },
        tools: { renderer: 'lemo', lemo: t.lemo, chromium: t.chromium, ffmpeg: t.ffmpeg },
      };
    },
    async run() {
      const p = proj();
      const doc = JSON.parse(fs.readFileSync(path.join(P.stage, 'data', 'resolved.json'), 'utf8')) as { dur: number; scenes: Array<{ id: string; t0: number; t1: number }> };
      fs.rmSync(P.render, { recursive: true, force: true });
      const r = LemoRenderer.fromConfig(cfg);
      const size = { width: p.output.width, height: p.output.height };
      const video = await r.video(P.stage, { fps: p.output.fps, size, out: path.join(P.render, 'video.mp4'), ...(S.workers ? { workers: S.workers } : {}) });
      const plan = sampleTimes(doc.scenes, doc.dur, p.output.fps, { every: S.frameEvery, posterAt: S.posterAt, afterChange: S.afterChange });
      const times = [...new Set([plan.poster, ...plan.every.map(x => x.t), ...plan.scenes.map(x => x.t)])].sort((a, b) => a - b);
      const files = await r.stills(P.stage, times, path.join(P.render, 'frames'), size);
      const fileAt = (t: number): string => path.basename(files[times.indexOf(t)]!);
      const facts = await probeMedia(cfg, video.file);
      const meta = {
        contract: 'reel.render/v1', project: p.id, renderer: 'lemo', tools: await tools(cfg),
        fps: p.output.fps, size, dur: doc.dur,
        video: { file: 'video.mp4', codec: facts.video?.codec, pixFmt: facts.video?.pixFmt, frames: facts.video?.frames, duration: facts.video?.duration, fps: facts.video?.fps, width: facts.video?.width, height: facts.video?.height },
        samples: { poster: fileAt(plan.poster), every: plan.every.map(x => ({ t: x.t, file: fileAt(x.t) })), scenes: plan.scenes.map(x => ({ scene: x.scene, t: x.t, file: fileAt(x.t) })) },
      };
      const expected = Math.round(doc.dur * p.output.fps);
      if (!facts.video || Math.abs((facts.video.frames ?? 0) - expected) > 1) throw new EngineError('STAGE_FAILED', `render produced ${facts.video?.frames} frames, expected ${expected}`);
      writeJson(path.join(P.render, 'render.json'), meta);
      return { outputs: [P.render], meta: { renderMs: video.ms, frames: facts.video.frames, log: video.log.slice(-3) } };
    },
  };

  const audio: StageDef = {
    // depends on voice only: scenes enter through planAudio (events and times), so visual-only edits keep the audio
    id: 'audio', version: 1, deps: ['voice'], phase: 'run',
    async identity() {
      const plan = await planAudio(cfg, projectDir);
      if (!plan.ok) throw new EngineError('STAGE_FAILED', `audio cannot be planned: ${plan.issues.filter(i => i.severity === 'error').map(i => i.code).join(', ')}`);
      return { inputs: { plan: plan.identity }, config: cfg.audio, tools: {} };
    },
    async run() {
      const r = await runAudio(cfg, projectDir);
      const rep = r.report;
      if (!rep) throw new EngineError('STAGE_FAILED', `audio failed: ${r.issues.filter(i => i.severity === 'error').map(i => `${i.code} ${i.message}`).join('; ')}`);
      if (!rep.ok) throw new EngineError('STAGE_FAILED', `audio QC failed: ${rep.qc.filter(c => c.status === 'fail').map(c => `${c.id}: ${c.detail}`).join('; ')}`);
      const pid = proj().id;
      return {
        outputs: [path.join(P.audio, 'master.wav'), path.join(P.audio, `${pid}.m4a`), path.join(P.audio, 'audio-timeline.json')],
        meta: { cached: rep.cached, final: (rep.mastering as { final: unknown }).final, ducking: rep.ducking, qcWarnings: rep.qc.filter(c => c.status === 'warn').map(c => c.id) },
      };
    },
  };

  const mux: StageDef = {
    id: 'mux', version: 1, deps: ['render', 'audio', 'voice'], phase: 'run',
    async identity() {
      const p = proj();
      return {
        inputs: { subtitles: p.subtitles?.srt ?? true, title: p.title, language: p.language },
        config: { profile: S.profile, fps: p.output.fps, size: [p.output.width, p.output.height] },
        tools: { ffmpeg: (await tools(cfg)).ffmpeg, engine: ENGINE_VERSION },
      };
    },
    async run() {
      const p = proj();
      const subs = p.subtitles?.srt ?? true;
      const out = path.join(P.pkg, `${p.id}.mp4`);
      fs.rmSync(P.pkg, { recursive: true, force: true });
      const res = await muxMp4(cfg, {
        video: path.join(P.render, 'video.mp4'), audio: path.join(P.audio, `${p.id}.m4a`),
        ...(subs ? { subtitles: { file: srtOf(p), language: p.language } } : {}),
        out, fps: p.output.fps, size: { width: p.output.width, height: p.output.height }, profile: S.profile,
        metadata: { title: p.title, language: p.language, comment: `Reel Engine ${ENGINE_VERSION} · project ${p.id}`, encoder: `reel-engine ${ENGINE_VERSION}` },
      });
      const info = writeJson(path.join(P.pkg, 'mux.json'), { contract: 'reel.mux/v1', project: p.id, file: path.basename(out), videoMode: res.videoMode, audio: 'stream copy of the phase-4 AAC', subtitles: subs ? 'mov_text' : 'none', profile: S.profile });
      return { outputs: [out, info], meta: { muxMs: res.ms } };
    },
  };

  const qc: StageDef = {
    id: 'qc', version: 1, deps: ['mux', 'render', 'audio', 'voice'], phase: 'run',
    async identity() {
      return { inputs: {}, config: { minPsnr: S.minPsnr, loudnessTolerance: S.loudnessTolerance, version: 1 }, tools: { ffmpeg: (await tools(cfg)).ffmpeg } };
    },
    async run() {
      const p = proj();
      const render = JSON.parse(fs.readFileSync(path.join(P.render, 'render.json'), 'utf8')) as { dur: number; samples: { scenes: Array<{ scene: string; t: number; file: string }> } };
      const report = JSON.parse(fs.readFileSync(path.join(P.audio, 'report.json'), 'utf8')) as AudioReport;
      const target = (report.mastering as { target: { targetLufs: number; truePeak: number } }).target;
      const subs = p.subtitles?.srt ?? true;
      const r = await finalQc(cfg, {
        project: p.id, mp4: path.join(P.pkg, `${p.id}.mp4`), dur: render.dur, fps: p.output.fps, size: { width: p.output.width, height: p.output.height },
        aac: path.join(P.audio, `${p.id}.m4a`), loudness: { targetLufs: target.targetLufs, truePeak: target.truePeak, tolerance: S.loudnessTolerance },
        subtitles: { enabled: subs, srt: subs ? srtOf(p) : null, language: p.language },
        samples: render.samples.scenes.map(s => ({ scene: s.scene, t: s.t, still: path.join(P.render, 'frames', s.file) })),
        audioReportOk: report.ok, videoMode: S.profile.video, minPsnr: S.minPsnr,
      });
      const file = writeJson(path.join(P.qc, 'qc.json'), r);
      if (!r.ok) throw new EngineError('QC_FAILED', `final QC failed: ${r.checks.filter(c => c.status === 'fail').map(c => `${c.id}: ${c.detail}`).join('; ')}`);
      return { outputs: [file], meta: { summary: r.summary } };
    },
  };

  const finalize: StageDef = {
    id: 'finalize', version: 1, deps: ['qc', 'mux', 'render', 'voice'], phase: 'run',
    async identity() {
      return { inputs: {}, config: { out: path.relative(cfg.root, P.out) }, tools: {} };
    },
    async run() {
      const p = proj();
      fs.rmSync(P.out, { recursive: true, force: true });
      fs.mkdirSync(P.out, { recursive: true });
      const outputs: string[] = [];
      const copy = (src: string, name: string): void => {
        const dst = path.join(P.out, name);
        fs.copyFileSync(src, dst);
        outputs.push(dst);
      };
      copy(path.join(P.pkg, `${p.id}.mp4`), `${p.id}.mp4`);
      if (p.subtitles?.srt ?? true) copy(srtOf(p), path.basename(srtOf(p)));
      const render = JSON.parse(fs.readFileSync(path.join(P.render, 'render.json'), 'utf8')) as { samples: { poster: string } };
      copy(path.join(P.render, 'frames', render.samples.poster), 'poster.jpg');
      copy(path.join(P.qc, 'qc.json'), 'qc.json');
      return { outputs, meta: { out: P.out } };
    },
  };

  return { stages: [validate, voice, stage, render, audio, mux, qc, finalize], paths: P, project };
}
