// reel clip: an existing video in, the same video out with subtitles, background music and (mode narrate) a voice
// reading a script written from the client's brief.
//
//   narrate     brief → script.json (script provider) → voice (engine voice stage) → lines placed on the clip
//   transcribe  the clip's own speech → words (faster-whisper) → subtitles.srt, editable
//   both        mix + mastering (engine mixer) → subtitles burnt in and muxed with FFmpeg → out/<id>/<id>.mp4
//
// The picture never goes through the browser renderer, so a clip has no length limit and is not re-timed.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { sha256File } from '../contracts/assets.js';
import { IssueList, type Issue } from '../contracts/issues.js';
import { runAudioJob } from '../audio/worker.js';
import { EngineError } from '../shared/errors.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { runVoice, voiceDirFor } from '../voice/pipeline.js';
import { extractAudio, needsOriginal, runClipAudio } from './audio.js';
import { CLIP_FILE, loadClip, SCRIPT_FILE, SUBTITLES_FILE, type Clip } from './contract.js';
import { cuesFromLines, cuesFromTranscript, placeNarration, type Cue, type PlacedLine, type SpokenLine, type Word } from './place.js';
import { probe, renderFinal, sampleFrames, type MediaInfo } from './render.js';
import { countWords, resolveScript, wordBudget, type Script, type ScriptProvider } from './script.js';
import { buildAss, buildSrt, parseSrt, themeSubtitles } from './subtitles.js';

export interface ClipOptions {
  /** Stop after the script is written (mode narrate), to review script.json before any audio is made. */
  scriptOnly?: boolean;
  /** Write the script, or transcribe the speech, again even when a saved result exists. */
  rewrite?: boolean;
  /** Skip the speech check of the narration (word times are then spread by word length). */
  noAsr?: boolean;
  /** Test seam: replaces the script provider named in clip.json. */
  scriptProvider?: ScriptProvider;
  log?: (line: string) => void;
}

export interface ClipReport {
  contract: 'reel.clipreport/v1';
  clip: string;
  mode: Clip['mode'];
  engine: string;
  source: { file: string; sha256: string; width: number; height: number; duration: number; hasAudio: boolean };
  script?: { file: string; reused: boolean; lines: number; words: number; budget: number; source: Script['source'] };
  narration?: { lines: number; speech: number; gap: number; first: number; last: number };
  subtitles: { cues: number; burnIn: boolean; file: string; source: 'narration' | 'transcript' | 'edited' };
  audio: { master: { integrated: number; truePeak: number }; aac: { integrated: number; truePeak: number }; duckingDb: number | null; music: boolean; original: 'speech' | 'bed' | 'removed' };
  output: { file: string; sha256: string; bytes: number; duration: number };
}

export interface ClipResult {
  ok: boolean;
  issues: Issue[];
  clip?: Clip;
  script?: { file: string; reused: boolean; lines: Script['lines']; words: number; budget: number };
  out?: string;
  report?: ClipReport;
}

export function clipBuildDir(cfg: EngineConfig, id: string): string {
  return path.join(cfg.paths.build, 'clips', id);
}

const VOICE_SECTION = 'clip';

/** The engine's voice stage reads a project; this is the smallest one that carries the clip's narration. */
function voiceProject(cfg: EngineConfig, clip: Clip, script: Script): Record<string, unknown> {
  const provider = clip.voice?.provider ?? 'edge';
  const lang = clip.language.toLowerCase().split('-')[0]!;
  const voice = clip.voice?.voice ?? cfg.voice.defaultVoices[provider]?.[lang];
  return {
    contract: 'reel.project/v1',
    id: `clip-${clip.id}`.slice(0, 64),
    title: clip.id,
    language: clip.language,
    output: { width: 1920, height: 1080, fps: 24 },
    theme: clip.theme ?? 'neutral',
    voice: { provider, ...(voice ? { voice } : {}), ...(clip.voice?.speed ? { speed: clip.voice.speed } : {}) },
    sections: [{ id: VOICE_SECTION }],
    narration: script.lines.map(l => ({ id: l.id, section: VOICE_SECTION, text: l.text, ...(l.say ? { say: l.say } : {}) })),
  };
}

async function narrate(cfg: EngineConfig, clip: Clip, script: Script, buildDir: string, opts: ClipOptions, issues: IssueList): Promise<SpokenLine[] | null> {
  const projectDir = path.join(buildDir, 'project');
  fs.mkdirSync(projectDir, { recursive: true });
  const project = voiceProject(cfg, clip, script);
  fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify(project, null, 2) + '\n');
  const v = await runVoice(cfg, projectDir, { ...(opts.noAsr ? { noAsr: true } : {}) });
  issues.add(v.issues.map(i => ({ ...i, file: i.file === 'project.json' ? SCRIPT_FILE : i.file })));
  if (!v.ok || !v.timeline) return null;
  const voiceDir = voiceDirFor(cfg, project.id as string);
  return v.timeline.lines.map(l => ({
    id: l.id,
    text: l.text,
    duration: l.audio!.duration,
    file: path.join(voiceDir, l.audio!.file),
    words: (l.words ?? []).map(w => ({ w: w.w, t0: Math.max(0, w.t0 - l.t0), t1: Math.max(0, w.t1 - l.t0) })),
  }));
}

async function transcribe(cfg: EngineConfig, clip: Clip, wav: string): Promise<Word[]> {
  const r = await runAudioJob<{ words: Array<[string, number, number]> }>(cfg, { op: 'transcribe', audio: wav, language: clip.language.toLowerCase().split('-')[0], model: cfg.voice.whisperModel }, 2 * 60 * 60_000);
  return r.words.map(([w, t0, t1]) => ({ w, t0, t1 }));
}

export async function runClip(cfg: EngineConfig, clipDir: string, opts: ClipOptions = {}): Promise<ClipResult> {
  const log = opts.log ?? ((): void => {});
  const loaded = loadClip(clipDir);
  const issues = new IssueList();
  issues.add(loaded.issues);
  if (!loaded.ok || !loaded.clip) return { ok: false, issues: issues.items };
  const { clip, dir } = loaded as { clip: Clip; dir: string };
  const fail = (): ClipResult => ({ ok: false, issues: issues.items, clip });
  const video = path.join(dir, clip.video);
  let info: MediaInfo;
  try {
    info = await probe(cfg, video);
  } catch (e) {
    issues.error('CLIP_VIDEO_UNREADABLE', CLIP_FILE, '/video', (e as Error).message);
    return fail();
  }
  if (!info.hasVideo || !(info.duration > 0)) {
    issues.error('CLIP_VIDEO_UNREADABLE', CLIP_FILE, '/video', `"${clip.video}" has no picture or no length`);
    return fail();
  }
  if (clip.mode === 'transcribe' && !info.hasAudio) {
    issues.error('CLIP_NO_SPEECH', CLIP_FILE, '/mode', `"${clip.video}" has no sound to transcribe; use mode "narrate"`);
    return fail();
  }
  if (clip.mode === 'narrate' && clip.original?.keep && !info.hasAudio) issues.warn('CLIP_NO_ORIGINAL', CLIP_FILE, '/original/keep', `"${clip.video}" has no sound to keep`);
  const dur = Math.round(info.duration * 1000) / 1000;
  const buildDir = clipBuildDir(cfg, clip.id);
  fs.mkdirSync(buildDir, { recursive: true });
  const cueOpts = { maxChars: clip.subtitles?.maxCharsPerRow ?? 42, maxRows: clip.subtitles?.maxRows ?? 2 };
  log(`clip ${clip.id}: ${info.width}x${info.height}, ${dur} s, ${info.hasAudio ? 'with' : 'no'} sound, mode ${clip.mode}`);

  // ---- words and their times ----
  let lines: PlacedLine[] = [];
  let cues: Cue[];
  let cueSource: ClipReport['subtitles']['source'];
  let scriptInfo: ClipResult['script'];
  let scriptSource: Script['source'] | undefined;
  let narration: ClipReport['narration'];
  const original = needsOriginal(clip) && info.hasAudio ? await extractAudio(cfg, video) : null;
  if (clip.mode === 'narrate') {
    const frames = clip.script?.frames ?? 0;
    const s = await resolveScript(dir, clip, dur, { ...(opts.scriptProvider ? { provider: opts.scriptProvider } : {}), ...(opts.rewrite ? { rewrite: true } : {}), frames: () => sampleFrames(cfg, video, dur, frames) });
    const budget = wordBudget(dur, clip.voice?.speed ?? 1);
    scriptInfo = { file: s.file, reused: s.reused, lines: s.script.lines, words: countWords(s.script.lines), budget };
    scriptSource = s.script.source;
    log(`script: ${s.script.lines.length} lines, ${scriptInfo.words} words (budget ${budget}), ${s.reused ? 'reused' : 'written'} → ${s.file}`);
    if (opts.scriptOnly) return { ok: true, issues: issues.items, clip, script: scriptInfo };
    const spoken = await narrate(cfg, clip, s.script, buildDir, opts, issues);
    if (!spoken) return { ...fail(), script: scriptInfo };
    const placed = placeNarration(spoken, dur);
    if (!placed.ok) {
      issues.error('CLIP_NARRATION_TOO_LONG', SCRIPT_FILE, '/lines', `the narration needs ${placed.needed} s and the clip lasts ${dur} s: shorten ${SCRIPT_FILE} (${scriptInfo.words} words; about ${budget} fit) or raise voice.speed`);
      return { ...fail(), script: scriptInfo };
    }
    lines = placed.lines;
    cues = cuesFromLines(lines, dur, cueOpts);
    cueSource = 'narration';
    narration = { lines: lines.length, speech: Math.round(spoken.reduce((n, l) => n + l.duration, 0) * 1000) / 1000, gap: placed.gap, first: lines[0]!.t0, last: lines[lines.length - 1]!.t1 };
    log(`voice: ${narration.speech} s of speech in ${lines.length} lines, ${placed.gap} s between them`);
  } else {
    const srtFile = path.join(dir, SUBTITLES_FILE);
    if (fs.existsSync(srtFile) && !opts.rewrite) {
      cues = parseSrt(fs.readFileSync(srtFile, 'utf8'));
      cueSource = 'edited';
      log(`subtitles: ${cues.length} cues read from ${srtFile}`);
    } else {
      const words = await transcribe(cfg, clip, original!);
      cues = cuesFromTranscript(words, dur, cueOpts);
      cueSource = 'transcript';
      if (cues.length) fs.writeFileSync(srtFile, buildSrt(cues));
      log(`subtitles: ${words.length} words heard, ${cues.length} cues → ${srtFile}`);
    }
    if (cues.length === 0) {
      issues.error('CLIP_NO_SPEECH', CLIP_FILE, '/mode', `no speech was recognised in "${clip.video}"`);
      return fail();
    }
  }

  // ---- sound ----
  const audio = await runClipAudio(cfg, { clipDir: dir, clip, dur, lines, original, outDir: path.join(buildDir, 'audio') });
  const fin = audio.mastering.final;
  const duck = (audio.report.ducking as { measuredDb: number | null } | undefined)?.measuredDb ?? null;
  log(`audio: ${fin.aac.integrated} LUFS, true peak ${fin.aac.truePeak} dB${clip.music ? `, music ducked ${duck ?? '?'} dB under speech` : ''}`);

  // ---- picture ----
  const theme = themeSubtitles(cfg.paths.themes, clip.theme ?? 'neutral');
  fs.writeFileSync(path.join(buildDir, 'subs.ass'), buildAss(cues, theme.style, info, cueOpts.maxChars));
  fs.writeFileSync(path.join(buildDir, 'subs.srt'), buildSrt(cues));
  const fonts = path.join(buildDir, 'fonts');
  fs.rmSync(fonts, { recursive: true, force: true });
  if (theme.fontsDir) fs.cpSync(theme.fontsDir, fonts, { recursive: true });
  fs.copyFileSync(audio.aac, path.join(buildDir, 'audio.m4a'));
  const out = path.join(cfg.paths.out, clip.id, `${clip.id}.mp4`);
  const burnIn = clip.subtitles?.burnIn ?? true;
  await renderFinal(cfg, buildDir, { video, audio: 'audio.m4a', ass: 'subs.ass', srt: 'subs.srt', fontsDir: theme.fontsDir ? 'fonts' : null, duration: dur, language: clip.language, out, burnIn });

  // ---- check what was written ----
  const made = await probe(cfg, out);
  if (!made.hasVideo || !made.hasAudio) issues.error('CLIP_OUTPUT_INCOMPLETE', out, '', `the output has ${made.hasVideo ? '' : 'no picture'}${made.hasAudio ? '' : ' no sound'}`);
  if (Math.abs(made.duration - dur) > 0.25) issues.error('CLIP_OUTPUT_LENGTH', out, '', `the output lasts ${made.duration} s, the clip ${dur} s`);
  if (made.width !== info.width || made.height !== info.height) issues.error('CLIP_OUTPUT_SIZE', out, '', `the output is ${made.width}x${made.height}, the clip ${info.width}x${info.height}`);
  const report: ClipReport = {
    contract: 'reel.clipreport/v1',
    clip: clip.id,
    mode: clip.mode,
    engine: ENGINE_VERSION,
    source: { file: clip.video, sha256: await sha256File(video), width: info.width, height: info.height, duration: dur, hasAudio: info.hasAudio },
    ...(scriptInfo && scriptSource ? { script: { file: SCRIPT_FILE, reused: scriptInfo.reused, lines: scriptInfo.lines.length, words: scriptInfo.words, budget: scriptInfo.budget, source: scriptSource } } : {}),
    ...(narration ? { narration } : {}),
    subtitles: { cues: cues.length, burnIn, file: 'subs.srt', source: cueSource },
    audio: {
      master: { integrated: fin.master.integrated, truePeak: fin.master.truePeak },
      aac: { integrated: fin.aac.integrated, truePeak: fin.aac.truePeak },
      duckingDb: duck,
      music: clip.music !== undefined,
      original: clip.mode === 'transcribe' ? 'speech' : audio.mix.buses.bed ? 'bed' : 'removed',
    },
    output: { file: out, sha256: await sha256File(out), bytes: fs.statSync(out).size, duration: made.duration },
  };
  fs.writeFileSync(path.join(buildDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  return { ok: issues.errors.length === 0, issues: issues.items, clip, ...(scriptInfo ? { script: scriptInfo } : {}), out, report };
}

/** Runs a clip and turns engine errors (a tool that failed, a provider that is not set up) into issues. */
export async function runClipSafe(cfg: EngineConfig, clipDir: string, opts: ClipOptions = {}): Promise<ClipResult> {
  try {
    return await runClip(cfg, clipDir, opts);
  } catch (e) {
    if (!(e instanceof EngineError)) throw e;
    const issues = new IssueList();
    issues.error(`CLIP_${e.code}`, CLIP_FILE, '', e.hint ? `${e.message} (${e.hint})` : e.message);
    return { ok: false, issues: issues.items };
  }
}
