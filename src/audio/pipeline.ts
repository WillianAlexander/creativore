// Audio stage: voice timeline + scenes → events → registry (narration, music, effects) → audio timeline → mix with
// ducking → FFmpeg mastering (WAV PCM 24-bit + AAC) → QC → report. Independent of visual rendering (events come from
// the template modules in Node). Cached by a hash of every input file and parameter.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { sha256File } from '../contracts/assets.js';
import { IssueList, type Issue } from '../contracts/issues.js';
import { ajvErrorsToIssues, schemaValidator, validateDocument } from '../contracts/registry.js';
import type { Project } from '../contracts/types.js';
import { PROJECT_FILE } from '../contracts/validate.js';
import { runProcess } from '../process/runner.js';
import type { ThemeData } from '../runtime/core.js';
import { resolveProject } from '../scenes/resolver.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { projectDirFor } from '../stage/stage-project.js';
import { TemplateRegistry } from '../templates/registry.js';
import { loadVoiceTimeline, voiceDirFor } from '../voice/pipeline.js';
import { readGitCommit } from '../lemo/detect.js';
import { extractEvents } from './events.js';
import { ffmpegVersion, master, measureLoudness } from './master.js';
import { runQc, type Analysis, type QcCheck } from './qc.js';
import { AudioRegistry } from './registry.js';
import { buildAudioTimeline, musicPlan, type AudioTimeline } from './timeline.js';
import { runAudioJob } from './worker.js';

/** Bump when the audio engine's output for identical inputs changes. */
export const AUDIO_ENGINE_VERSION = 1;

export interface AudioOptions {
  force?: boolean;
}

export interface AudioReport {
  contract: 'reel.audioreport/v1';
  project: string;
  engine: { version: string; audio: number; ffmpeg: string };
  cacheKey: string;
  cached: boolean;
  inputs: Array<{ id: string; kind: string; sha256: string; duration: number; origin: string }>;
  stems: Record<string, unknown>;
  ducking: Record<string, unknown>;
  mastering: Record<string, unknown>;
  outputs: Record<string, { file: string; sha256: string; bytes: number }>;
  qc: QcCheck[];
  ok: boolean;
  timings: Record<string, number>;
}

export interface AudioResult {
  ok: boolean;
  issues: Issue[];
  report?: AudioReport;
  audioDir?: string;
  timeline?: AudioTimeline;
}

const sha = (x: unknown): string => createHash('sha256').update(JSON.stringify(x)).digest('hex');

export function audioDirFor(cfg: EngineConfig, id: string): string {
  return path.join(cfg.paths.build, id, 'audio');
}

async function durationOf(cfg: EngineConfig, file: string): Promise<number> {
  const r = await runProcess(cfg.tools.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeoutMs: 30_000 });
  return Number(r.stdout.trim());
}

export interface AudioDescriptor {
  audioEngine: number;
  engine: string;
  ffmpeg: string;
  lemoCommit: string | null;
  timeline: AudioTimeline;
  narration: Array<{ id: string; sha256: string }>;
  music: { kind: 'preset' | 'asset' | 'none'; preset?: string; bpm: number; key: string; seed: number; dur?: number; asset?: string; sha256?: string };
  sfx: string[];
}

export interface AudioPlan {
  ok: boolean;
  issues: Issue[];
  project?: Project;
  dir: string;
  /** sha256 of the descriptor: the audio stage identity. */
  identity?: string;
  descriptor?: AudioDescriptor;
  timeline?: AudioTimeline;
  voiceTimeline?: import('../contracts/types.js').Timeline;
  unmapped?: Array<{ type: string; count: number }>;
  events?: { all: number; mapped: number };
}

/**
 * Everything the audio result depends on, computed without generating music or effects, mixing or mastering:
 * narration WAV hashes, music spec (preset parameters or asset hash), effect recipes, the audio timeline (events,
 * times, levels, ducking, mastering targets) and engine/tool versions.
 */
export async function planAudio(cfg: EngineConfig, target: string): Promise<AudioPlan> {
  const issues = new IssueList();
  const dir = projectDirFor(cfg, target);
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    issues.error('FILE_MISSING', PROJECT_FILE, '', (e as Error).message);
    return { ok: false, issues: issues.items, dir };
  }
  const v = validateDocument(doc, 'project', PROJECT_FILE);
  issues.add(v.issues);
  if (!v.ok) return { ok: false, issues: issues.items, dir };
  const p = doc as Project;

  // ---- narration timing (phase 3) and scenes (phase 2) ----
  const vt = loadVoiceTimeline(cfg, p);
  if (!vt.timeline) {
    issues.error('AUDIO_NO_VOICE', 'timeline.json', '', `no current voice timeline (${vt.reason}); run reel voice ${p.id} first`);
    return { ok: false, issues: issues.items, dir, project: p };
  }
  const templates = await TemplateRegistry.discover([cfg.paths.templates]);
  const res = await resolveProject(dir, { templates, themesDir: cfg.paths.themes, timeline: vt.timeline, preferCanvas2d: cfg.render.preferCanvas2d });
  issues.add(res.issues);
  if (!res.ok || !res.resolved || !res.theme) return { ok: false, issues: issues.items, dir, project: p };
  const foley = res.theme.manifest.foley ?? {};
  const events = await extractEvents(res.resolved, templates, res.theme.manifest as unknown as ThemeData);
  const built = buildAudioTimeline(p, vt.timeline, events, foley, cfg.audio);
  const atl = built.timeline;
  for (const u of built.unmapped) issues.warn('SFX_UNMAPPED', 'theme.json', '/foley', `${u.count} "${u.type}" event(s) have no foley recipe in theme "${p.theme}" and stay silent`);
  const tv = schemaValidator('audiotimeline', 1);
  if (!tv(atl)) {
    issues.add(ajvErrorsToIssues(tv.errors, 'audio-timeline.json', 'AUDIO_TIMELINE_INVALID'));
    return { ok: false, issues: issues.items, dir, project: p };
  }
  const mp = musicPlan(p, cfg.audio);
  let music: AudioDescriptor['music'] = { kind: mp.kind, bpm: mp.bpm, key: mp.key, seed: mp.seed };
  if (mp.kind === 'preset') music = { ...music, preset: mp.preset!, dur: atl.dur };
  if (mp.kind === 'asset') {
    const a = (p.assets ?? []).find(x => x.id === mp.asset);
    if (!a || a.type !== 'audio') {
      issues.error('MUSIC_ASSET', PROJECT_FILE, '/music/asset', `music asset "${mp.asset}" is not an audio asset of the project`);
      return { ok: false, issues: issues.items, dir, project: p };
    }
    music = { ...music, asset: a.id, sha256: await sha256File(path.join(dir, a.path)) };
  }
  const descriptor: AudioDescriptor = {
    audioEngine: AUDIO_ENGINE_VERSION,
    engine: ENGINE_VERSION,
    ffmpeg: await ffmpegVersion(cfg),
    lemoCommit: readGitCommit(cfg.lemo.path)?.sha ?? null, // effects come from Lemo's sfx.py
    timeline: atl,
    narration: vt.timeline.lines.map(l => ({ id: l.id, sha256: l.audio!.sha256 })),
    music,
    sfx: built.sfxRecipes,
  };
  return {
    ok: true, issues: issues.items, project: p, dir, identity: sha(descriptor), descriptor, timeline: atl, voiceTimeline: vt.timeline,
    unmapped: built.unmapped, events: { all: events.length, mapped: events.filter(e => foley[e.type]).length },
  };
}

export async function runAudio(cfg: EngineConfig, target: string, opts: AudioOptions = {}): Promise<AudioResult> {
  const t0 = Date.now();
  const timings: Record<string, number> = {};
  const mark = (k: string, since: number): void => { timings[k] = Date.now() - since; };
  let since = Date.now();
  const plan = await planAudio(cfg, target);
  const issues = new IssueList();
  issues.add(plan.issues);
  if (!plan.ok) return { ok: false, issues: issues.items };
  const p = plan.project!;
  const dir = plan.dir;
  const vt = { timeline: plan.voiceTimeline! };
  const atl = plan.timeline!;
  const built = { sfxRecipes: plan.descriptor!.sfx, unmapped: plan.unmapped! };
  mark('timeline', since);

  // ---- registry: narration, music, effects ----
  since = Date.now();
  const reg = new AudioRegistry();
  const voiceDir = voiceDirFor(cfg, p.id);
  for (const l of vt.timeline.lines) await reg.addWav(`nar:${l.id}`, 'narration', path.join(voiceDir, l.audio!.file), `voice line ${l.id}`);
  const cacheRoot = path.join(cfg.paths.cache, 'audio');
  const mp = musicPlan(p, cfg.audio);
  if (mp.kind === 'asset') {
    const a = (p.assets ?? []).find(x => x.id === mp.asset)!;
    await reg.addExternal(cfg, 'music', 'music', path.join(dir, a.path), path.join(cacheRoot, 'external'), `project asset ${a.id}`);
  } else if (mp.kind === 'preset') {
    const params = { v: AUDIO_ENGINE_VERSION, preset: mp.preset, dur: atl.dur, bpm: mp.bpm, key: mp.key, seed: mp.seed };
    const out = path.join(cacheRoot, 'music', `${sha(params)}.wav`);
    if (!fs.existsSync(out)) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      await runAudioJob(cfg, { op: 'music', ...params, out: `${out}.part.wav` });
      fs.renameSync(`${out}.part.wav`, out);
    }
    await reg.addWav('music', 'music', out, `music preset ${mp.preset} (${mp.bpm} bpm, ${mp.key}, seed ${mp.seed})`);
  }
  const sfxDir = path.join(cacheRoot, 'sfx');
  const missing = built.sfxRecipes.filter(r => !fs.existsSync(path.join(sfxDir, `${r}-v${AUDIO_ENGINE_VERSION}.wav`)));
  if (missing.length) {
    fs.mkdirSync(sfxDir, { recursive: true });
    await runAudioJob(cfg, { op: 'sfx', recipes: missing.map(r => ({ recipe: r, out: path.join(sfxDir, `${r}-v${AUDIO_ENGINE_VERSION}.wav`) })) });
  }
  for (const r of built.sfxRecipes) await reg.addWav(`sfx:${r}`, 'sfx', path.join(sfxDir, `${r}-v${AUDIO_ENGINE_VERSION}.wav`), `sfx recipe ${r} (Lemo sfx.py)`);
  mark('registry', since);

  // ---- cache ----
  const ffv = plan.descriptor!.ffmpeg;
  const key = sha({ audio: AUDIO_ENGINE_VERSION, engine: ENGINE_VERSION, ffmpeg: ffv, timeline: atl, sources: reg.list().map(e => [e.id, e.sha256]) });
  const outDir = audioDirFor(cfg, p.id);
  const reportFile = path.join(outDir, 'report.json');
  if (!opts.force && fs.existsSync(reportFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as AudioReport;
      const intact = prev.cacheKey === key && Object.values(prev.outputs).every(o => fs.existsSync(path.join(outDir, o.file)));
      if (intact) {
        let same = true;
        for (const o of Object.values(prev.outputs)) if ((await sha256File(path.join(outDir, o.file))) !== o.sha256) same = false;
        if (same) return { ok: prev.ok, issues: issues.items, report: { ...prev, cached: true }, audioDir: outDir, timeline: atl };
      }
    } catch {
      /* unreadable report: rebuild */
    }
  }

  // ---- mix ----
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'stems'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'audio-timeline.json'), JSON.stringify(atl, null, 2) + '\n');
  since = Date.now();
  const stems = { narration: path.join(outDir, 'stems', 'narration.wav'), music: path.join(outDir, 'stems', 'music.wav'), sfx: path.join(outDir, 'stems', 'sfx.wav') };
  const premixFile = path.join(outDir, 'premix.wav');
  const mix = await runAudioJob<Record<string, any>>(cfg, {
    op: 'mix', dur: atl.dur, tracks: atl.tracks, buses: atl.buses, ducking: atl.ducking,
    sources: Object.fromEntries(reg.list().map(e => [e.id, e.file])),
    out: { stems, premix: premixFile },
  });
  mark('mix', since);

  // ---- master ----
  since = Date.now();
  const masterFile = path.join(outDir, 'master.wav');
  const aacFile = path.join(outDir, `${p.id}.m4a`);
  const m = await master(cfg, premixFile, masterFile, aacFile, { lufs: atl.master.targetLufs, truePeak: atl.master.truePeak, aacBitrate: atl.master.aacBitrate });
  mark('master', since);

  // ---- QC ----
  since = Date.now();
  const narrationFiles = reg.list().filter(e => e.kind === 'narration').map(e => e.file);
  const an = await runAudioJob<{ results: Analysis[] }>(cfg, { op: 'analyze', files: [masterFile, premixFile, ...narrationFiles], silenceDb: -60, minSilence: 1.5 });
  const [mA, pA, ...inA] = an.results as [Analysis, Analysis, ...Analysis[]];
  const mapped = plan.events!.mapped;
  const qc = runQc({
    timeline: atl,
    sourceDurations: Object.fromEntries(reg.list().map(e => [e.id, e.duration])),
    master: mA,
    masterLoudness: m.final.master,
    aacLoudness: m.final.aac,
    aacDuration: await durationOf(cfg, aacFile),
    premix: pA,
    inputs: reg.list().filter(e => e.kind === 'narration').map((e, i) => ({ id: e.id, analysis: inA[i]! })),
    ducking: { enabled: atl.ducking.enabled, targetDb: atl.ducking.amountDb, measuredDb: (mix.ducking as { measuredDb: number | null }).measuredDb },
    events: { mapped: atl.buses.sfx.enabled ? mapped : 0, placed: atl.tracks.filter(t => t.bus === 'sfx').length },
  });
  mark('qc', since);
  for (const c of qc) {
    if (c.status === 'fail') issues.error(`QC_${c.id.toUpperCase().replace(/-/g, '_')}`, 'report.json', '/qc', c.detail);
    else if (c.status === 'warn') issues.warn(`QC_${c.id.toUpperCase().replace(/-/g, '_')}`, 'report.json', '/qc', c.detail);
  }

  const outputs: AudioReport['outputs'] = {};
  for (const [k, f] of Object.entries({ master: masterFile, aac: aacFile, premix: premixFile, narration: stems.narration, music: stems.music, sfx: stems.sfx, timeline: path.join(outDir, 'audio-timeline.json') })) {
    outputs[k] = { file: path.relative(outDir, f).split(path.sep).join('/'), sha256: await sha256File(f), bytes: fs.statSync(f).size };
  }
  timings.total = Date.now() - t0;
  const report: AudioReport = {
    contract: 'reel.audioreport/v1',
    project: p.id,
    engine: { version: ENGINE_VERSION, audio: AUDIO_ENGINE_VERSION, ffmpeg: ffv },
    cacheKey: key,
    cached: false,
    inputs: reg.list().map(e => ({ id: e.id, kind: e.kind, sha256: e.sha256, duration: e.duration, origin: e.origin })),
    stems: { gains: mix.gains, levels: mix.levels, speechSeconds: mix.speechSeconds, prePeakDb: mix.prePeakDb, tracks: mix.tracks, sfxEvents: { placed: atl.tracks.filter(t => t.bus === 'sfx').length, unmapped: built.unmapped } },
    ducking: mix.ducking,
    mastering: { target: atl.master, pass1: m.pass1, attempts: m.attempts, final: m.final },
    outputs,
    qc,
    ok: !qc.some(c => c.status === 'fail'),
    timings,
  };
  const rv = schemaValidator('audioreport', 1);
  if (!rv(report)) issues.add(ajvErrorsToIssues(rv.errors, 'report.json', 'AUDIO_REPORT_INVALID'));
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  return { ok: report.ok && issues.errors.length === 0, issues: issues.items, report, audioDir: outDir, timeline: atl };
}

export { measureLoudness };
