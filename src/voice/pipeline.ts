// Voice stage: narration → audio (cached per line) → speech check → word alignment → voice timeline → SRT.
// Outputs under <build>/<project>/voice/: current/<line>.wav, voice.json (reel.voice/v1), timeline.json
// (reel.timeline/v1, source "voice") and subtitles_<lang>.srt. Shared audio cache: <paths.cache>/voice/<key>.wav.
// Deterministic for the same inputs once the cache holds the audio; no LLM, and network only for edge-tts and the
// first Whisper model download.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { sha256File } from '../contracts/assets.js';
import { IssueList, ptr, type Issue } from '../contracts/issues.js';
import { ajvErrorsToIssues, schemaValidator, validateDocument } from '../contracts/registry.js';
import type { Project, Timeline, VoiceLine, VoiceManifest } from '../contracts/types.js';
import { PROJECT_FILE } from '../contracts/validate.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { runProcess } from '../process/runner.js';
import { buildVoiceTimeline, narrationHash, voiceSettingsHash, type VoicedLine } from '../timeline/service.js';
import { alignWords } from './align.js';
import { runAsr, whisperLanguage, type AsrResult } from './asr.js';
import { lemoPython, makeProvider, providerLang, pythonEnv, VoiceError, type ProviderName, type SynthRequest, type VoiceProvider } from './providers.js';
import { readWavInfo } from './wav.js';
import { adoptVoice, identifyVoiceReuse, VOICE_REUSE_FILE, type IdentifiedVoiceReuse, type VoiceReuseIdentity } from './reuse.js';

export interface VoiceOptions {
  /** Override the project's provider (e.g. try edge). */
  provider?: ProviderName;
  /** Skip the speech check (timings then come from text proportions). */
  noAsr?: boolean;
  /** Re-synthesise even when the cache has the audio. */
  force?: boolean;
  /** Test seam: replaces the provider factory. */
  providerFactory?: (name: ProviderName) => VoiceProvider;
  /** Test seam: replaces the speech check. */
  asrRunner?: typeof runAsr;
  /** Native stage decision; null explicitly freezes the default path. */
  identifiedReuse?: IdentifiedVoiceReuse | null;
}

export interface VoiceResult {
  ok: boolean;
  issues: Issue[];
  project?: string;
  voiceDir?: string;
  manifest?: VoiceManifest;
  timeline?: Timeline;
  srt?: string;
  reuseEvidence?: string;
  reuseIdentity?: VoiceReuseIdentity;
  stats?: { lines: number; synthesised: number; cached: number; providers: Record<string, number>; speech: number; dur: number };
}

const sha = (x: unknown): string => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');

export function voiceDirFor(cfg: EngineConfig, projectId: string): string {
  return path.join(cfg.paths.build, projectId, 'voice');
}

/** Voice for a provider: the project's own when it uses that provider, else the engine default for its language. */
export function voiceFor(cfg: EngineConfig, p: Project, provider: ProviderName): string {
  if (provider === p.voice.provider && p.voice.voice) return p.voice.voice;
  if (provider === 'file') return 'recording';
  const lang = p.language.toLowerCase().split('-')[0]!;
  const v = cfg.voice.defaultVoices[provider]?.[lang];
  if (!v) throw new VoiceError(provider, 'input', `no ${provider} voice for language "${lang}": set voice.voice or voice.defaultVoices.${provider}.${lang}`);
  return v;
}

function requestFor(cfg: EngineConfig, p: Project, provider: ProviderName, projectDir: string): SynthRequest[] {
  const voice = voiceFor(cfg, p, provider);
  const assets = new Map((p.assets ?? []).map(a => [a.id, a]));
  const lang = providerLang(provider, p.language, provider === p.voice.provider ? p.voice.lang : undefined);
  return p.narration.map(l => ({
    id: l.id,
    spoken: l.say ?? l.text,
    voice,
    ...(p.voice.speed ? { speed: p.voice.speed } : {}),
    ...(lang ? { lang } : {}),
    ...(provider === 'file' && l.file && assets.get(l.file) ? { source: path.join(projectDir, assets.get(l.file)!.path), trim: p.voice.trimSilence ?? true } : {}),
  }));
}

/** Cache key scheme version: bump when the key's ingredients change. */
export const CACHE_KEY_VERSION = 2;

/** Everything that can change the audio: text, provider, model, voice, language and the exact parameters (and the recording's bytes). */
export function cacheKey(k: { provider: ProviderName; model: string; voice: string; language: string; params: Record<string, unknown>; spoken: string; sourceSha: string | null }): string {
  return sha({ v: CACHE_KEY_VERSION, ...k });
}

export type Alignment = 'asr' | 'partial' | 'approximate';

export function alignmentOf(words: Array<{ source?: string }>): Alignment {
  const timed = words.filter(w => w.source === 'asr').length;
  return timed === words.length && words.length > 0 ? 'asr' : timed === 0 ? 'approximate' : 'partial';
}

export async function runVoice(cfg: EngineConfig, projectDir: string, opts: VoiceOptions = {}): Promise<VoiceResult> {
  const issues = new IssueList();
  const dir = path.resolve(projectDir);
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(dir, PROJECT_FILE), 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    issues.error('FILE_MISSING', PROJECT_FILE, '', `cannot read project.json: ${(e as Error).message}`);
    return { ok: false, issues: issues.items };
  }
  const v = validateDocument(doc, 'project', PROJECT_FILE);
  issues.add(v.issues);
  if (!v.ok) return { ok: false, issues: issues.items };
  const p = doc as Project;
  if (p.narration.length === 0) {
    issues.error('NARRATION_EMPTY', PROJECT_FILE, '/narration', 'the project has no narration lines');
    return { ok: false, issues: issues.items, project: p.id };
  }
  try {
    let identified = opts.identifiedReuse;
    if (identified === undefined) {
      const snapshot = await identifyVoiceReuse(cfg, dir, p);
      identified = snapshot ? { snapshot, expected: snapshot.identity } : null;
    }
    if (identified) {
      if (opts.provider || opts.force || opts.noAsr) throw new Error('voice overrides are incompatible with verified reuse');
      return adoptVoice(cfg, dir, p, identified, requestFor(cfg, p, p.voice.provider, dir)[0]!, voiceDirFor(cfg, p.id), CACHE_KEY_VERSION);
    }
  } catch (e) {
    issues.error('VOICE_REUSE_INVALID', VOICE_REUSE_FILE, '', (e as Error).message);
    return { ok: false, issues: issues.items, project: p.id };
  }
  const factory = opts.providerFactory ?? ((n: ProviderName) => makeProvider(n, cfg));
  const primary: ProviderName = opts.provider ?? p.voice.provider;
  const fallbackSetting = p.voice.fallback ?? 'none';
  const fallback: ProviderName | null = opts.provider ? null : fallbackSetting !== 'none' && fallbackSetting !== primary ? fallbackSetting : null;

  const voiceDir = voiceDirFor(cfg, p.id);
  const currentDir = path.join(voiceDir, 'current');
  const cacheDir = path.join(cfg.paths.cache, 'voice');
  fs.mkdirSync(cacheDir, { recursive: true });

  // ---- synthesis with per-line cache and provider fallback ----
  type Planned = { req: SynthRequest; key: string; provider: ProviderName; model: string; language: string; params: Record<string, unknown>; fallbackFrom?: ProviderName; cached: boolean };
  const plan = async (provider: ProviderName): Promise<Planned[]> => {
    const reqs = requestFor(cfg, p, provider, dir);
    const prov = factory(provider);
    const model = await prov.model();
    const out: Planned[] = [];
    for (const r of reqs) {
      const srcSha = r.source ? await sha256File(r.source) : null;
      const params = prov.params(r);
      const language = r.lang ?? p.language;
      const key = cacheKey({ provider, model, voice: r.voice, language, params, spoken: r.spoken, sourceSha: srcSha });
      out.push({ req: r, key, provider, model, language, params, cached: !opts.force && fs.existsSync(path.join(cacheDir, `${key}.wav`)) });
    }
    return out;
  };
  let planned: Planned[];
  try {
    planned = await plan(primary);
  } catch (e) {
    const kind = e instanceof VoiceError ? e.kind : 'input';
    if (!(kind === 'unavailable' && fallback)) {
      issues.error('VOICE_CONFIG', PROJECT_FILE, '/voice', (e as Error).message);
      return { ok: false, issues: issues.items, project: p.id };
    }
    // the primary provider cannot even describe its model (e.g. Kokoro files missing): plan every line for the fallback
    planned = [];
    try {
      planned = (await plan(fallback)).map(x => ({ ...x, fallbackFrom: primary }));
      issues.warn('VOICE_FALLBACK', PROJECT_FILE, '/voice/fallback', `${primary} unavailable (${(e as Error).message.split('\n')[0]}): using ${fallback}`);
    } catch (e2) {
      issues.error('VOICE_FAILED', PROJECT_FILE, '/voice/fallback', `${fallback}: ${(e2 as Error).message}`);
      return { ok: false, issues: issues.items, project: p.id };
    }
  }
  const synthesise = async (items: Planned[], provider: ProviderName): Promise<void> => {
    if (items.length === 0) return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `reel-voice-${provider}-`));
    try {
      const outs = await factory(provider).synth(items.map(i => i.req), tmp);
      for (const o of outs) {
        const item = items.find(i => i.req.id === o.id)!;
        fs.copyFileSync(o.wav, path.join(cacheDir, `${item.key}.wav`));
        fs.writeFileSync(path.join(cacheDir, `${item.key}.json`), JSON.stringify({ cacheKey: CACHE_KEY_VERSION, provider, model: item.model, voice: item.req.voice, language: item.language, params: item.params, spoken: item.req.spoken }, null, 1));
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  const missing = planned.filter(i => !i.cached);
  try {
    for (const prov of [...new Set(missing.map(m => m.provider))]) await synthesise(missing.filter(m => m.provider === prov), prov);
  } catch (e) {
    const err = e as VoiceError;
    if (!fallback || !(e instanceof VoiceError) || err.kind === 'input') {
      issues.error('VOICE_FAILED', PROJECT_FILE, '/voice/provider', `${primary}: ${err.message}`);
      return { ok: false, issues: issues.items, project: p.id };
    }
    issues.warn('VOICE_FALLBACK', PROJECT_FILE, '/voice/fallback', `${primary} failed (${err.kind}): using ${fallback} for ${missing.length} line(s)`);
    let alt: Planned[];
    try {
      alt = (await plan(fallback)).filter(a => missing.some(m => m.req.id === a.req.id));
      await synthesise(alt.filter(a => !a.cached), fallback);
    } catch (e2) {
      issues.error('VOICE_FAILED', PROJECT_FILE, '/voice/fallback', `${fallback}: ${(e2 as Error).message}`);
      return { ok: false, issues: issues.items, project: p.id };
    }
    planned = planned.map(item => {
      const a = alt.find(x => x.req.id === item.req.id);
      return a ? { ...a, fallbackFrom: primary } : item;
    });
  }

  // ---- current/<line>.wav + metadata ----
  fs.rmSync(currentDir, { recursive: true, force: true });
  fs.mkdirSync(currentDir, { recursive: true });
  const lines: VoiceLine[] = [];
  for (const item of planned) {
    const src = path.join(cacheDir, `${item.key}.wav`);
    const rel = `current/${item.req.id}.wav`;
    fs.copyFileSync(src, path.join(voiceDir, rel));
    const info = readWavInfo(src);
    lines.push({
      id: item.req.id,
      provider: item.provider,
      voice: item.req.voice,
      ...(item.fallbackFrom ? { fallbackFrom: item.fallbackFrom } : {}),
      key: item.key,
      file: rel,
      sha256: await sha256File(src),
      duration: Math.round(info.duration * 1000) / 1000,
      sampleRate: info.sampleRate,
      spoken: item.req.spoken,
      model: item.model,
      language: item.language,
      params: item.params,
      cached: item.cached,
    });
  }

  // ---- speech check + word timings ----
  const asrPolicy = p.voice.asr?.policy ?? 'warn';
  const asrEnabled = !opts.noAsr && (p.voice.asr?.enabled ?? true) && asrPolicy !== 'off';
  const model = p.voice.asr?.model ?? cfg.voice.whisperModel;
  let asr: AsrResult | null = null;
  if (asrEnabled) {
    asr = await (opts.asrRunner ?? runAsr)(cfg, p.narration.map(l => ({ id: l.id, expected: l.asr ?? l.say ?? l.text })), currentDir, { language: p.language, model });
    if (!asr.ran) {
      const msg = `speech check could not run: ${asr.error}`;
      if (asrPolicy === 'fail') issues.error('ASR_UNAVAILABLE', PROJECT_FILE, '/voice/asr', msg);
      else issues.warn('ASR_UNAVAILABLE', PROJECT_FILE, '/voice/asr', `${msg}; word times are interpolated`);
    }
  }
  const asrById = new Map((asr?.lines ?? []).map(l => [l.id, l]));
  let mismatches = 0;
  for (const [i, l] of p.narration.entries()) {
    const a = asrById.get(l.id);
    const vl = lines.find(x => x.id === l.id)!;
    vl.asr = a ? { status: a.status, heard: a.heard, score: a.score } : { status: 'skipped' };
    if (a?.status === 'mismatch') {
      mismatches++;
      const msg = `line "${l.id}" sounds different (score ${a.score}): expected "${l.asr ?? l.say ?? l.text}", heard "${a.heard}"; add "asr" with the expected spelling if the audio is right`;
      if (asrPolicy === 'fail') issues.error('ASR_MISMATCH', PROJECT_FILE, ptr('narration', i), msg);
      else issues.warn('ASR_MISMATCH', PROJECT_FILE, ptr('narration', i), msg);
    }
  }
  if (issues.errors.length) return { ok: false, issues: issues.items, project: p.id };

  // ---- alignment → timeline → SRT ----
  const settings = { provider: primary, fallback, models: [...new Set(planned.map(x => x.model))], voice: planned[0]!.req.voice, speed: p.voice.speed ?? null, lang: planned[0]!.req.lang ?? null, trim: p.voice.trimSilence ?? null };
  const voiced = new Map<string, VoicedLine>();
  for (const l of p.narration) {
    const vl = lines.find(x => x.id === l.id)!;
    const heard = asrById.get(l.id)?.words ?? [];
    voiced.set(l.id, { id: l.id, duration: vl.duration, file: vl.file, sha256: vl.sha256, words: alignWords(l.text.split(/\s+/).filter(Boolean), heard, vl.duration, p.language) });
  }
  const timeline = buildVoiceTimeline(p, voiced, { voiceHash: voiceSettingsHash(settings) });
  const approx: string[] = [];
  for (const tl of timeline.lines) {
    const vl = lines.find(x => x.id === tl.id)!;
    vl.alignment = tl.alignment!;
    if (tl.alignment === 'approximate') approx.push(tl.id);
  }
  if (approx.length) {
    const why = !asrEnabled ? 'speech check disabled' : asr && !asr.ran ? 'speech check unavailable' : 'no recognised words';
    issues.warn('ALIGNMENT_APPROXIMATE', 'timeline.json', '/lines', `word times are approximate (${why}) for ${approx.length} line(s): ${approx.join(', ')}; subtitles are spread by word length`);
  }
  const tv = schemaValidator('timeline', 1);
  if (!tv(timeline)) {
    issues.add(ajvErrorsToIssues(tv.errors, 'timeline.json', 'TIMELINE_INVALID'));
    return { ok: false, issues: issues.items, project: p.id };
  }
  const manifest: VoiceManifest = {
    contract: 'reel.voice/v1',
    project: p.id,
    inputs: { narration: narrationHash(p), voice: voiceSettingsHash(settings) },
    engine: { version: ENGINE_VERSION, cacheKey: CACHE_KEY_VERSION },
    lines,
    asr: { enabled: asrEnabled, ...(asrEnabled ? { model, language: whisperLanguage(p.language), policy: asrPolicy, mismatches } : {}) },
  };
  const mv = schemaValidator('voice', 1);
  if (!mv(manifest)) {
    issues.add(ajvErrorsToIssues(mv.errors, 'voice.json', 'VOICE_MANIFEST_INVALID'));
    return { ok: false, issues: issues.items, project: p.id };
  }
  fs.writeFileSync(path.join(voiceDir, 'voice.json'), JSON.stringify(manifest, null, 2) + '\n');
  fs.writeFileSync(path.join(voiceDir, 'timeline.json'), JSON.stringify(timeline, null, 2) + '\n');
  if (asr?.ran) fs.writeFileSync(path.join(voiceDir, 'asr.json'), JSON.stringify(asr, null, 2) + '\n');

  // SRT through Lemo's own exporter (core/render/srt.py)
  const cues = path.join(voiceDir, 'cues.json');
  fs.writeFileSync(cues, JSON.stringify(timeline.subtitles.map(c => ({ t0: c.t0, t1: c.t1, text: c.text })), null, 1));
  const srt = path.join(voiceDir, `subtitles_${p.language.toLowerCase().split('-')[0]}.srt`);
  try {
    const r = await runProcess(lemoPython(cfg), [path.join(cfg.lemo.path, 'core', 'render', 'srt.py'), cues, srt], { cwd: cfg.lemo.path, env: pythonEnv(cfg), timeoutMs: 60_000 });
    if (!r.ok) issues.error('SRT_FAILED', 'subtitles.srt', '', `srt.py failed: ${r.spawnError?.message ?? r.stderr.trim()}`);
  } catch (e) {
    issues.error('SRT_FAILED', 'subtitles.srt', '', (e as Error).message);
  }

  const providers: Record<string, number> = {};
  for (const l of lines) providers[l.provider] = (providers[l.provider] ?? 0) + 1;
  return {
    ok: issues.errors.length === 0,
    issues: issues.items,
    project: p.id,
    voiceDir,
    manifest,
    timeline,
    srt,
    stats: {
      lines: lines.length,
      synthesised: lines.filter(l => !l.cached).length,
      cached: lines.filter(l => l.cached).length,
      providers,
      speech: Math.round(lines.reduce((s, l) => s + l.duration, 0) * 1000) / 1000,
      dur: timeline.dur,
    },
  };
}

/** The saved voice timeline when it matches the project's current narration; otherwise why not. */
export function loadVoiceTimeline(cfg: EngineConfig, p: Project): { timeline: Timeline | null; reason: 'missing' | 'stale' | 'invalid' | null } {
  const f = path.join(voiceDirFor(cfg, p.id), 'timeline.json');
  if (!fs.existsSync(f)) return { timeline: null, reason: 'missing' };
  let t: Timeline;
  try {
    t = JSON.parse(fs.readFileSync(f, 'utf8')) as Timeline;
  } catch {
    return { timeline: null, reason: 'invalid' };
  }
  if (!schemaValidator('timeline', 1)(t)) return { timeline: null, reason: 'invalid' };
  if (t.inputs?.narration !== narrationHash(p)) return { timeline: null, reason: 'stale' };
  // the audio the timeline points at must still be there, byte for byte
  for (const l of t.lines) {
    if (!l.audio) return { timeline: null, reason: 'invalid' };
    const wav = path.join(voiceDirFor(cfg, p.id), l.audio.file);
    if (!fs.existsSync(wav) || createHash('sha256').update(fs.readFileSync(wav)).digest('hex') !== l.audio.sha256) return { timeline: null, reason: 'stale' };
  }
  return { timeline: t, reason: null };
}
