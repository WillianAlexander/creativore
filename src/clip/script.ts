// Narration script for a clip: written by a script provider (an LLM) from the client's brief, saved as script.json
// next to clip.json and reused until the brief changes. The file is the user's to edit: an edited script is kept.
// The rest of the engine never calls a model; it reads script.json like any other narration.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { schemaValidator } from '../contracts/registry.js';
import { EngineError } from '../shared/errors.js';
import { briefOf, SCRIPT_FILE, type Clip } from './contract.js';

export interface ScriptLine {
  id: string;
  text: string;
  say?: string;
}

export interface Script {
  contract: 'reel.script/v1';
  clip: string;
  source: 'manual' | { provider: string; model: string; request: string };
  lines: ScriptLine[];
}

export interface Frame {
  /** Seconds from the start of the clip. */
  t: number;
  jpeg: Buffer;
}

export interface ScriptRequest {
  /** Instructions for the writer: language, length, form of the answer. */
  system: string;
  /** The client's brief, verbatim. */
  prompt: string;
  model: string;
  language: string;
  duration: number;
  maxWords: number;
  frames: Frame[];
}

/** A service that turns a brief into narration lines. Add one in SCRIPT_PROVIDERS to make it selectable. */
export interface ScriptProvider {
  name: string;
  defaultModel: string;
  write(req: ScriptRequest): Promise<{ lines: string[]; model: string }>;
}

export const SCRIPT_PROVIDERS: Record<string, () => Promise<ScriptProvider>> = {
  anthropic: async () => (await import('./script-anthropic.js')).anthropicProvider(),
};

export const DEFAULT_SCRIPT_PROVIDER = 'anthropic';

/** Bump when systemPrompt or wordBudget change what a provider is asked for. */
export const SCRIPT_RULES_VERSION = 1;

const WORDS_PER_SECOND = 2.8; // a little under the 3.1 measured on es-ES-AlvaroNeural at speed 1, to leave room
const SPEECH_SHARE = 0.8; // the rest is the pauses between lines
const EDGES = 1.4; // silence kept at the start and the end of the clip

/** Words a narration may have to fit a clip of this length, pauses included. */
export function wordBudget(duration: number, speed = 1): number {
  return Math.max(0, Math.floor((duration - EDGES) * SPEECH_SHARE * WORDS_PER_SECOND * speed));
}

export function systemPrompt(r: { language: string; duration: number; maxWords: number }): string {
  return [
    'You write the voice-over for a short video. A text-to-speech voice will read your lines aloud over the picture, and the same lines are shown as subtitles.',
    `Write in the language ${r.language}, in the register the brief asks for.`,
    `The video lasts ${Math.round(r.duration)} seconds. The whole narration must stay within ${r.maxWords} words: a longer one does not fit and cannot be played. Shorter is fine when the brief needs less.`,
    'Split it into lines of one sentence each, about 8 to 16 words, because each line becomes one clip of audio with a short pause after it.',
    'Write only words to be spoken: no stage directions, speaker names, headings, emojis, hashtags or markup, since the voice would read them out or the subtitles would show them.',
    'Write numbers, units and abbreviations the way they should be heard when the usual reading is ambiguous.',
    'Follow the brief for content and tone. Do not invent facts, prices, dates or claims the brief does not give you.',
    'When stills of the video are attached, each one is labelled with its time; let the narration follow what is on screen at about that moment.',
    'Answer with the lines only, in order.',
  ].join('\n');
}

const sha = (x: unknown): string => createHash('sha256').update(JSON.stringify(x)).digest('hex');

export function normaliseLines(texts: string[]): ScriptLine[] {
  return texts
    .map(t => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((text, i) => ({ id: `n${String(i + 1).padStart(2, '0')}`, text }));
}

export interface ResolveOptions {
  /** Test seam, and the way to plug a provider without registering it. */
  provider?: ScriptProvider;
  /** Write the script again even when the saved one matches the brief. */
  rewrite?: boolean;
  /** Stills to send with the brief; called only when the script is actually written. */
  frames?: () => Promise<Frame[]>;
}

function readScript(file: string): Script | null {
  if (!fs.existsSync(file)) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    throw new EngineError('USAGE', `${SCRIPT_FILE} is not valid JSON: ${(e as Error).message}`);
  }
  const v = schemaValidator('script', 1);
  if (!v(doc)) throw new EngineError('USAGE', `${SCRIPT_FILE} is not a reel.script/v1 document: ${(v.errors ?? []).map(e => `${e.instancePath} ${e.message}`).join('; ')}`);
  return doc as Script;
}

/**
 * The script to narrate: the saved one when it was written by hand or from this same brief, else a new one from
 * the provider (saved before returning).
 */
export async function resolveScript(dir: string, clip: Clip, duration: number, opts: ResolveOptions = {}): Promise<{ script: Script; reused: boolean; file: string }> {
  const file = path.join(dir, SCRIPT_FILE);
  const saved = readScript(file);
  if (saved?.source === 'manual') return { script: saved, reused: true, file };
  const prompt = briefOf(dir, clip);
  if (!prompt) {
    if (saved) return { script: saved, reused: true, file };
    throw new EngineError('USAGE', `clip "${clip.id}" has no brief (script.prompt) and no ${SCRIPT_FILE}`);
  }
  const name = opts.provider?.name ?? clip.script?.provider ?? DEFAULT_SCRIPT_PROVIDER;
  const make = SCRIPT_PROVIDERS[name];
  if (!opts.provider && !make) throw new EngineError('USAGE', `unknown script provider "${name}"; available: ${Object.keys(SCRIPT_PROVIDERS).join(', ')}`);
  const provider = opts.provider ?? (await make!());
  const model = clip.script?.model ?? provider.defaultModel;
  const maxWords = wordBudget(duration, clip.voice?.speed ?? 1);
  const frameCount = clip.script?.frames ?? 0;
  // a script is tied to what it was asked for; the length is rounded so a re-encode of the clip does not rewrite it
  const request = sha({ v: SCRIPT_RULES_VERSION, provider: name, model, prompt, language: clip.language, duration: Math.round(duration), maxWords, frames: frameCount });
  if (!opts.rewrite && saved && typeof saved.source === 'object' && saved.source.request === request) return { script: saved, reused: true, file };

  const answer = await provider.write({
    system: systemPrompt({ language: clip.language, duration, maxWords }),
    prompt, model, language: clip.language, duration, maxWords,
    frames: frameCount > 0 && opts.frames ? await opts.frames() : [],
  });
  const lines = normaliseLines(answer.lines);
  if (lines.length === 0) throw new EngineError('STAGE_FAILED', `script provider "${name}" returned no narration lines`);
  const script: Script = { contract: 'reel.script/v1', clip: clip.id, source: { provider: name, model: answer.model, request }, lines };
  fs.writeFileSync(file, JSON.stringify(script, null, 2) + '\n');
  return { script, reused: false, file };
}

export function countWords(lines: ScriptLine[]): number {
  return lines.reduce((n, l) => n + (l.say ?? l.text).split(/\s+/).filter(Boolean).length, 0);
}
