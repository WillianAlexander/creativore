import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EngineConfig } from '../config/config.js';
import { sha256File } from '../contracts/assets.js';
import { schemaValidator } from '../contracts/registry.js';
import type { Project, Timeline, VoiceManifest } from '../contracts/types.js';
import { ENGINE_VERSION } from '../shared/meta.js';
import { buildVoiceTimeline, voiceSettingsHash } from '../timeline/service.js';
import type { VoiceResult } from './pipeline.js';
import { KokoroProvider, type SynthRequest } from './providers.js';
import { readVerifiedWav } from './wav.js';
import { publishVerifiedVoice } from './publish-reuse.js';

export const VOICE_REUSE_FILE = 'voice-reuse.json';
const CONTRACT = 'reel.voice-reuse/v1';
const KINDS = ['wav', 'srt', 'manifest', 'timeline'] as const;
type Kind = (typeof KINDS)[number];
type Ref = Readonly<{ path: string; sha256: string }>;
interface Input { ref: Ref; bytes: Buffer }
interface Bundle { descriptor: Ref; resources: Record<Kind, Input> }
export interface VoiceReuseIdentity {
  readonly stage: 'voice';
  readonly project: string;
  readonly projectDir: string;
  readonly projectInputs: readonly Ref[];
  readonly descriptor: Ref;
  readonly inputs: Readonly<Record<Kind, Ref>>;
  readonly model: string;
}
export interface VoiceReuseSnapshot { readonly identity: VoiceReuseIdentity }
export interface IdentifiedVoiceReuse { readonly snapshot: VoiceReuseSnapshot; readonly expected: VoiceReuseIdentity }
// Buffer views are deliberately never exposed, even through the frozen identity.
const bundles = new WeakMap<VoiceReuseSnapshot, Bundle>();
const MAX_WAV = 64 * 1024 * 1024;
const MAX_DOCUMENT = 1024 * 1024;
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const decode = (bytes: Buffer): string => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const parse = (bytes: Buffer): unknown => JSON.parse(decode(bytes));
const hasCode = (e: unknown, code: string): boolean => (e as NodeJS.ErrnoException)?.code === code;

// Use only physical project-local files. Compare the path and open descriptor
// after reading; the verified bytes, not a subsequent reopen, are adopted.
function readLocal(root: string, rel: string, limit: number): Buffer {
  const parts = rel.split('/');
  if (rel.length > 1024 || /[\\:\x00-\x1F]/.test(rel) || parts.some(p => !p || p === '.' || p === '..')) {
    throw new Error('reuse paths must be project-relative without traversal');
  }
  const inspect = (): { parents: fs.Stats[]; file: fs.Stats } => {
    let at = root;
    if (fs.realpathSync(root) !== root) throw new Error('reuse project root changed');
    const parents = [fs.lstatSync(root)];
    for (const [i, part] of parts.entries()) {
      at = path.join(at, part);
      const st = fs.lstatSync(at);
      if (i < parts.length - 1) {
        if (!st.isDirectory()) throw new Error(`reuse input has a nonphysical parent: ${rel}`);
        parents.push(st);
      } else {
        if (!st.isFile() || st.nlink !== 1) throw new Error(`reuse input is not a regular project file: ${rel}`);
        return { parents, file: st };
      }
    }
    throw new Error('invalid reuse path');
  };
  const same = (a: fs.Stats, b: fs.Stats): boolean => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
  const before = inspect();
  const fd = fs.openSync(path.join(root, rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const held = fs.fstatSync(fd);
    if (!held.isFile() || held.nlink !== 1 || !same(held, before.file) || held.size < 1 || held.size > limit) throw new Error(`invalid reuse input: ${rel}`);
    const bytes = Buffer.alloc(held.size);
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw new Error(`reuse input was truncated: ${rel}`);
      offset += n;
    }
    const after = inspect();
    if (!same(held, fs.fstatSync(fd)) || !same(held, after.file) || before.parents.some((st, i) => {
      const current = after.parents[i];
      return !current?.isDirectory() || st.dev !== current.dev || st.ino !== current.ino;
    })) throw new Error(`reuse input changed: ${rel}`);
    return bytes;
  } finally { fs.closeSync(fd); }
}

function readVoiceReuse(projectDir: string): Bundle | null {
  const root = fs.realpathSync(projectDir);
  try { fs.lstatSync(path.join(root, VOICE_REUSE_FILE)); } catch (e) { if (hasCode(e, 'ENOENT')) return null; throw e; }
  if (root !== path.resolve(projectDir)) throw new Error('verified reuse requires a physical project directory');
  const bytes = readLocal(root, VOICE_REUSE_FILE, MAX_DOCUMENT);
  const descriptor = parse(bytes) as Record<string, unknown> | null;
  if (!descriptor || descriptor.contract !== CONTRACT || Object.keys(descriptor).length !== KINDS.length + 1) throw new Error('invalid voice reuse descriptor');
  const resources = Object.fromEntries(KINDS.map(kind => {
    const ref = descriptor[kind] as Ref | undefined;
    if (!ref || Object.keys(ref).length !== 2 || typeof ref.path !== 'string' || typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)) {
      throw new Error(`reuse ${kind} requires a path and SHA-256`);
    }
    const bytes = readLocal(root, ref.path, kind === 'wav' ? MAX_WAV : MAX_DOCUMENT);
    if (sha(bytes) !== ref.sha256) throw new Error(`SHA-256 mismatch for reuse ${kind}`);
    return [kind, { ref, bytes }];
  })) as Record<Kind, Input>;
  return { descriptor: { path: VOICE_REUSE_FILE, sha256: sha(bytes) }, resources };
}

async function kokoroModel(cfg: EngineConfig): Promise<string> {
  // No provider probe, cache mutation, subprocess or model loading.
  const dir = path.join(cfg.lemo.path, 'core', 'tts');
  const [model, voices] = await Promise.all([sha256File(path.join(dir, 'kokoro-v1.0.onnx')), sha256File(path.join(dir, 'voices-v1.0.bin'))]);
  return `kokoro-v1.0@onnx:${model.slice(0, 16)}+voices:${voices.slice(0, 16)}`;
}

function projectInputs(dir: string, p: Project): readonly Ref[] {
  const project = readLocal(dir, 'project.json', MAX_DOCUMENT);
  if (!isDeepStrictEqual(parse(project), p)) throw new Error('verified reuse project revision changed');
  const refs: Ref[] = [Object.freeze({ path: 'project.json', sha256: sha(project) })];
  for (const file of ['scenes.json', 'plan.json']) {
    try { refs.push(Object.freeze({ path: file, sha256: sha(readLocal(dir, file, MAX_DOCUMENT)) })); }
    catch (e) { if (!hasCode(e, 'ENOENT')) throw e; }
  }
  return Object.freeze(refs);
}

function assertCurrent(identity: VoiceReuseIdentity, projectDir: string, p: Project): void {
  if (identity.stage !== 'voice' || path.resolve(projectDir) !== identity.projectDir || p.id !== identity.project) {
    throw new Error('verified reuse belongs to another stage or project');
  }
  if (!isDeepStrictEqual(projectInputs(identity.projectDir, p), identity.projectInputs)) throw new Error('verified reuse project revision changed');
  try {
    if (sha(readLocal(identity.projectDir, VOICE_REUSE_FILE, MAX_DOCUMENT)) === identity.descriptor.sha256) return;
  } catch (e) {
    throw new Error('verified reuse descriptor changed or disappeared', { cause: e });
  }
  throw new Error('verified reuse descriptor changed');
}

export async function identifyVoiceReuse(cfg: EngineConfig, projectDir: string, p: Project): Promise<VoiceReuseSnapshot | null> {
  const bundle = readVoiceReuse(projectDir);
  if (!bundle) return null;
  const identity: VoiceReuseIdentity = Object.freeze({
    stage: 'voice', project: p.id, projectDir: path.resolve(projectDir), projectInputs: projectInputs(path.resolve(projectDir), p),
    descriptor: Object.freeze({ ...bundle.descriptor }),
    inputs: Object.freeze(Object.fromEntries(KINDS.map(k => [k, Object.freeze({ ...bundle.resources[k].ref })])) as Record<Kind, Ref>),
    model: await kokoroModel(cfg),
  });
  assertCurrent(identity, projectDir, p);
  const snapshot = Object.freeze({ identity });
  bundles.set(snapshot, bundle);
  return snapshot;
}

function timestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000), pad = (n: number, digits = 2): string => String(n).padStart(digits, '0');
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

function checkSrt(bytes: Buffer, timeline: Timeline): void {
  // Compare semantics only; retain every original byte, including line endings.
  const actual = decode(bytes).replace(/\r\n/g, '\n').trimEnd().split(/\n\n/);
  if (timeline.subtitles.length === 0 || actual.length !== timeline.subtitles.length) throw new Error('reuse SRT cues do not match resolved narration');
  for (const [i, cue] of timeline.subtitles.entries()) {
    const [index, times, ...text] = actual[i]!.split('\n');
    if (index !== String(i + 1) || times !== `${timestamp(cue.t0)} --> ${timestamp(cue.t1)}` || text.join('\n') !== cue.text) {
      throw new Error('reuse SRT text or times do not match resolved narration');
    }
  }
}

export function adoptVoice(cfg: EngineConfig, projectDir: string, p: Project, identified: IdentifiedVoiceReuse, request: SynthRequest, voiceDir: string, scheme: number): VoiceResult {
  const { snapshot, expected } = identified;
  const bundle = bundles.get(snapshot), identity = snapshot.identity;
  if (!bundle || !isDeepStrictEqual(expected, identity)) throw new Error('verified reuse provenance does not match the identified stage');
  assertCurrent(identity, projectDir, p);
  if (p.narration.length !== 1 || p.voice.provider !== 'kokoro' || (p.voice.fallback ?? 'none') !== 'none') {
    throw new Error('verified reuse requires one Kokoro narration line without fallback');
  }
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(request.id)) throw new Error('invalid reuse line ID');
  const { wav, srt, manifest: sourceManifest, timeline: sourceTimeline } = bundle.resources;
  const manifest = parse(sourceManifest.bytes) as VoiceManifest, old = parse(sourceTimeline.bytes) as Timeline;
  if (!schemaValidator('voice', 1)(manifest) || !schemaValidator('timeline', 1)(old) || old.source !== 'voice' || !old.inputs ||
      old.project !== manifest.project || !isDeepStrictEqual(old.inputs, manifest.inputs) || manifest.lines.length !== 1 || old.lines.length !== 1 ||
      manifest.engine?.version !== ENGINE_VERSION || manifest.engine?.cacheKey !== scheme) throw new Error('incompatible source voice evidence');
  const line = manifest.lines[0]!, timed = old.lines[0]!, current = p.narration[0]!;
  const params = new KokoroProvider(cfg).params(request), model = identity.model;
  const voiceHash = voiceSettingsHash({ provider: 'kokoro', fallback: null, models: [model], voice: request.voice, speed: p.voice.speed ?? null, lang: request.lang ?? null, trim: p.voice.trimSilence ?? null });
  const audio = readVerifiedWav(wav.bytes), duration = Math.round(audio.duration * 1000) / 1000;
  if (audio.channels !== 1 || audio.bitsPerSample !== 16 || audio.sampleRate !== 24000 || duration <= 0 ||
      line.id !== current.id || timed.id !== current.id || timed.section !== current.section || timed.text !== current.text ||
      line.spoken !== request.spoken || line.provider !== 'kokoro' || line.fallbackFrom || line.voice !== request.voice || line.language !== request.lang ||
      line.model !== model || !isDeepStrictEqual(line.params, params) || manifest.inputs.voice !== voiceHash ||
      line.sha256 !== wav.ref.sha256 || timed.audio?.sha256 !== wav.ref.sha256 || timed.audio.file !== line.file ||
      line.duration !== duration || timed.audio.duration !== duration || line.sampleRate !== audio.sampleRate) throw new Error('reuse voice identity, script, parameters or measured WAV do not match');
  const file = `current/${request.id}.wav`;
  const words = (timed.words ?? []).map(w => {
    if (!w.source) throw new Error('reuse word alignment lacks provenance');
    return { w: w.w, source: w.source, t0: Math.round((w.t0 - timed.t0) * 1000) / 1000, t1: Math.round((w.t1 - timed.t0) * 1000) / 1000 };
  });
  if (words.map(w => w.w).join(' ') !== current.text.trim().split(/\s+/).join(' ') || words.some((w, i) =>
    w.t0 < (words[i - 1]?.t0 ?? 0) || w.t1 < w.t0 || w.t1 > duration)) throw new Error('reuse word alignment does not match the line');
  const timeline = buildVoiceTimeline(p, new Map([[request.id, { id: request.id, duration, file, sha256: wav.ref.sha256, words }]]), { voiceHash });
  checkSrt(srt.bytes, old);
  checkSrt(srt.bytes, timeline);
  const adopted: VoiceManifest = { ...manifest, project: p.id, inputs: { narration: timeline.inputs!.narration, voice: voiceHash }, lines: [{ ...line, file, cached: false }] };
  if (!schemaValidator('voice', 1)(adopted) || !schemaValidator('timeline', 1)(timeline)) throw new Error('reused voice output does not match native schemas');

  const evidence = 'reuse.json', srtName = `subtitles_${p.language.toLowerCase().split('-')[0]}.srt`;
  const inputs = Object.fromEntries(KINDS.map(k => [k, { path: bundle.resources[k].ref.path, sha256: sha(bundle.resources[k].bytes) }]));
  if (!isDeepStrictEqual(inputs, expected.inputs) || !isDeepStrictEqual(bundle.descriptor, expected.descriptor)) {
    throw new Error('verified reuse output provenance does not match the identified stage');
  }
  const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const files = new Map<string, Buffer>([[file, wav.bytes], [srtName, srt.bytes], ['voice.json', json(adopted)], ['timeline.json', json(timeline)], [evidence, json({
    contract: 'reel.voice-reuse-evidence/v1', descriptor: identity.descriptor, inputs, identity,
    sourceProject: manifest.project, project: p.id, voiceHash, duration,
  })]]);
  assertCurrent(identity, projectDir, p);
  publishVerifiedVoice(voiceDir, files);
  return { ok: true, issues: [], project: p.id, voiceDir, manifest: adopted, timeline, srt: path.join(voiceDir, srtName), reuseEvidence: path.join(voiceDir, evidence), reuseIdentity: identity,
    stats: { lines: 1, synthesised: 0, cached: 0, providers: { kokoro: 1 }, speech: duration, dur: timeline.dur } };
}
