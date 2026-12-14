// Subtitle files for a clip: ASS for burn-in with FFmpeg (libass), styled from the theme, and SRT for the
// selectable track. Projects draw their subtitles in the browser; a clip never goes through the browser, so the
// theme's subtitle style is translated to ASS here.
import fs from 'node:fs';
import path from 'node:path';
import { EngineError } from '../shared/errors.js';
import type { Cue } from './place.js';

export interface SubtitleStyle {
  family: string;
  /** Pixels on a 1080-line frame, as themes are designed. */
  size: number;
  bold: boolean;
  color: string;
  background?: string;
  /** Distance from the bottom edge, as a share of the height. */
  bottom: number;
  /** Width of the text block, as a share of the width. */
  maxWidth: number;
  padding: number;
}

export interface ThemeSubtitles {
  style: SubtitleStyle;
  /** Folder with the theme's font files. */
  fontsDir: string | null;
}

/** Reads the subtitle look of a theme: its "subtitles" block and the typography entry it points at. */
export function themeSubtitles(themesDir: string, theme: string): ThemeSubtitles {
  const dir = path.join(themesDir, theme);
  const file = path.join(dir, 'theme.json');
  if (!fs.existsSync(file)) throw new EngineError('USAGE', `theme "${theme}" not found in ${themesDir}`);
  const t = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    typography?: Record<string, { family: string; size: number; weight?: number }>;
    subtitles?: { style: string; color: string; background?: string; bottom: number; maxWidth?: number; padding?: number };
  };
  const s = t.subtitles;
  const type = s && t.typography?.[s.style];
  if (!s || !type) throw new EngineError('USAGE', `theme "${theme}" has no subtitle style`);
  const fonts = path.join(dir, 'fonts');
  return {
    style: { family: type.family, size: type.size, bold: (type.weight ?? 400) >= 600, color: s.color, ...(s.background ? { background: s.background } : {}), bottom: s.bottom, maxWidth: s.maxWidth ?? 0.8, padding: s.padding ?? 16 },
    fontsDir: fs.existsSync(fonts) ? fonts : null,
  };
}

/** CSS #rrggbb or #rrggbbaa → ASS &HAABBGGRR, where AA is transparency (00 opaque). */
export function assColor(css: string): string {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(css);
  if (!m) throw new EngineError('USAGE', `subtitle colour "${css}" is not #rrggbb or #rrggbbaa`);
  const alpha = 255 - parseInt(m[4] ?? 'ff', 16);
  return `&H${[alpha.toString(16).padStart(2, '0'), m[3], m[2], m[1]].join('').toUpperCase()}`;
}

function assTime(t: number): string {
  const cs = Math.round(t * 100);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${Math.floor(cs / 360000)}:${p(Math.floor(cs / 6000) % 60)}:${p(Math.floor(cs / 100) % 60)}.${p(cs % 100)}`;
}

/**
 * Breaks a cue into rows of at most maxChars, as even as possible: libass only wraps at the frame margin, which on
 * a wide frame leaves one very long row where the browser renderer would show two.
 */
export function wrapRows(text: string, maxChars: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const length = words.join(' ').length;
  if (length <= maxChars) return [words.join(' ')];
  const rows = Math.ceil(length / maxChars);
  const target = length / rows;
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    // close the row when adding the word would take it further from the even length than leaving it out
    if (cur && out.length < rows - 1 && (next.length > maxChars || Math.abs(next.length - target) > Math.abs(cur.length - target))) {
      out.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) out.push(cur);
  return out;
}

export function buildAss(cues: Cue[], s: SubtitleStyle, video: { width: number; height: number }, maxCharsPerRow = 42): string {
  const k = video.height / 1080;
  const px = (n: number): number => Math.round(n * k);
  const marginH = Math.round((video.width * (1 - s.maxWidth)) / 2);
  const box = s.background !== undefined;
  // BorderStyle 3 draws an opaque box behind each line in the outline colour; its padding is the outline width
  const style = [
    'Default', s.family, px(s.size), assColor(s.color), assColor(s.color), assColor(s.background ?? '#000000'), assColor(s.background ?? '#000000'),
    s.bold ? -1 : 0, 0, 0, 0, 100, 100, 0, 0, box ? 3 : 1, box ? Math.max(1, px(s.padding * 0.5)) : Math.max(1, px(3)), 0, 2, marginH, marginH, Math.round(video.height * s.bottom), 1,
  ].join(',');
  // braces open ASS override tags, so a cue may not contain them
  const text = (c: Cue): string => c.text.replace(/\{/g, '(').replace(/\}/g, ')').split(/\r?\n/).flatMap(row => wrapRows(row, maxCharsPerRow)).join('\\N');
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${video.width}`,
    `PlayResY: ${video.height}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: ${style}`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...cues.map(c => `Dialogue: 0,${assTime(c.t0)},${assTime(c.t1)},Default,,0,0,0,,${text(c)}`),
    '',
  ].join('\n');
}

function srtTime(t: number): string {
  const ms = Math.round(t * 1000);
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}

export function buildSrt(cues: Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.t0)} --> ${srtTime(c.t1)}\n${c.text}\n`).join('\n');
}

const SRT_TIME = /(\d+):(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d+):(\d{2}):(\d{2})[,.](\d{1,3})/;

export function parseSrt(srt: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const rows = block.split('\n').filter(r => r.trim() !== '');
    const at = rows.findIndex(r => SRT_TIME.test(r));
    if (at < 0) continue;
    const m = SRT_TIME.exec(rows[at]!)!;
    const sec = (i: number): number => Number(m[i]) * 3600 + Number(m[i + 1]) * 60 + Number(m[i + 2]) + Number(m[i + 3]!.padEnd(3, '0')) / 1000;
    const text = rows.slice(at + 1).join('\n').trim();
    if (text) cues.push({ t0: sec(1), t1: sec(5), text });
  }
  return cues;
}
