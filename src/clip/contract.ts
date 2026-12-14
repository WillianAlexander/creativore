// Clip contract (reel.clip/v1): an existing video that gets subtitles, background music and, optionally, a narration
// written from the client's brief. Everything a clip names lives in its own folder, next to clip.json.
import fs from 'node:fs';
import path from 'node:path';
import { IssueList, type Issue } from '../contracts/issues.js';
import { validateDocument } from '../contracts/registry.js';

export const CLIP_FILE = 'clip.json';
export const SCRIPT_FILE = 'script.json';
/** Subtitles of a transcribed clip: written once from the speech check, then the user's to correct. */
export const SUBTITLES_FILE = 'subtitles.srt';

export interface Clip {
  contract: 'reel.clip/v1';
  id: string;
  video: string;
  language: string;
  mode: 'narrate' | 'transcribe';
  theme?: string;
  script?: { provider?: string; model?: string; prompt?: string; promptFile?: string; frames?: number };
  voice?: { provider?: 'edge' | 'kokoro'; voice?: string; speed?: number };
  original?: { keep?: boolean; level?: number };
  music?: { file: string; level?: number; duck?: number };
  subtitles?: { burnIn?: boolean; maxRows?: number; maxCharsPerRow?: number };
}

export interface ClipLoad {
  ok: boolean;
  issues: Issue[];
  dir: string;
  clip?: Clip;
}

/** Reads clip.json, checks it against the contract and checks that every file it names is there. */
export function loadClip(clipDir: string): ClipLoad {
  const dir = path.resolve(clipDir);
  const issues = new IssueList();
  let doc: unknown;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(dir, CLIP_FILE), 'utf8').replace(/^﻿/, ''));
  } catch (e) {
    issues.error('FILE_MISSING', CLIP_FILE, '', `cannot read ${CLIP_FILE}: ${(e as Error).message}`);
    return { ok: false, issues: issues.items, dir };
  }
  const v = validateDocument(doc, 'clip', CLIP_FILE);
  issues.add(v.issues);
  if (!v.ok) return { ok: false, issues: issues.items, dir };
  const clip = doc as Clip;
  const has = (rel: string): boolean => fs.existsSync(path.join(dir, rel));
  if (!has(clip.video)) issues.error('CLIP_VIDEO_MISSING', CLIP_FILE, '/video', `video "${clip.video}" is not in ${dir}`);
  if (clip.music && !has(clip.music.file)) issues.error('CLIP_MUSIC_MISSING', CLIP_FILE, '/music/file', `music "${clip.music.file}" is not in ${dir}`);
  if (clip.mode === 'narrate') {
    if (clip.script?.promptFile && !has(clip.script.promptFile)) {
      issues.error('CLIP_BRIEF_MISSING', CLIP_FILE, '/script/promptFile', `brief "${clip.script.promptFile}" is not in ${dir}`);
    } else if (!clip.script?.prompt && !clip.script?.promptFile && !has(SCRIPT_FILE)) {
      issues.error('CLIP_NO_BRIEF', CLIP_FILE, '/script', `mode "narrate" needs script.prompt, script.promptFile or a ${SCRIPT_FILE} written by hand`);
    }
  }
  return { ok: issues.errors.length === 0, issues: issues.items, dir, clip };
}

/** The brief as text, from script.prompt or the file script.promptFile names. */
export function briefOf(dir: string, clip: Clip): string | null {
  if (clip.script?.prompt) return clip.script.prompt.trim();
  if (clip.script?.promptFile) return fs.readFileSync(path.join(dir, clip.script.promptFile), 'utf8').replace(/^﻿/, '').trim();
  return null;
}
