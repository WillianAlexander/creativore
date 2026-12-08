// ASR adapter: runs Lemo-Opuscar's core/tts/asr_check.py (faster-whisper) on the narration WAVs, reads its word
// timestamps (words.json) and per-line transcripts, and judges each line with the engine's own language-aware
// comparison (numbers spelled out, accents and punctuation ignored) instead of the script's English-only rule.
import fs from 'node:fs';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import type { TimedWord } from './align.js';
import { lemoPython, pythonEnv } from './providers.js';
import { textSimilarity } from './text.js';

export interface AsrLineInput {
  id: string;
  /** What the line should sound like (project "asr", else "say", else "text"). */
  expected: string;
}

export interface AsrLineResult {
  id: string;
  heard: string;
  score: number;
  status: 'ok' | 'mismatch';
  words: TimedWord[];
}

export interface AsrResult {
  ran: boolean;
  /** Why it did not run (model download blocked, venv without faster-whisper…). */
  error?: string;
  language: string;
  model: string;
  lines: AsrLineResult[];
}

/** Score at or above which a line counts as heard correctly. */
export const ASR_THRESHOLD = 0.85;

const LINE_RE = /^(OK {2}|DIFF) (\S+) \| (.*) → (.*?)(?: {3}\(.*\))?$/;

export function parseAsrStdout(stdout: string): Map<string, string> {
  const heard = new Map<string, string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const m = LINE_RE.exec(raw.trimEnd());
    if (m) heard.set(m[2]!, m[4]!.trim());
  }
  return heard;
}

export function whisperLanguage(bcp47: string): string {
  return bcp47.toLowerCase().split('-')[0]!;
}

export async function runAsr(cfg: EngineConfig, lines: AsrLineInput[], wavDir: string, opts: { language: string; model: string }): Promise<AsrResult> {
  const language = whisperLanguage(opts.language);
  const base = { language, model: opts.model };
  if (lines.length === 0) return { ran: true, ...base, lines: [] };
  const input = path.join(wavDir, 'asr-lines.json');
  fs.writeFileSync(input, JSON.stringify(lines.map(l => ({ id: l.id, text: l.expected })), null, 1));
  const script = path.join(cfg.lemo.path, 'core', 'tts', 'asr_check.py');
  const r = await runProcess(lemoPython(cfg), [script, input, wavDir, '--lang', language, '--model', opts.model], {
    cwd: cfg.lemo.path, env: pythonEnv(cfg), timeoutMs: 60 * 60_000,
  });
  // exit 0 = all lines matched by the script's rule, 1 = some differ (still a complete run), 2 = model failed to load
  const wordsFile = path.join(wavDir, 'words.json');
  if (r.spawnError || r.timedOut || (r.exitCode !== 0 && r.exitCode !== 1) || !fs.existsSync(wordsFile)) {
    const why = r.spawnError?.message ?? (r.timedOut ? 'timed out' : (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-4).join(' | '));
    return { ran: false, error: why || `asr_check.py exit ${r.exitCode}`, ...base, lines: [] };
  }
  const words = JSON.parse(fs.readFileSync(wordsFile, 'utf8')) as Record<string, Array<[string, number, number]>>;
  const heard = parseAsrStdout(r.stdout);
  return {
    ran: true,
    ...base,
    lines: lines.map(l => {
      const w = (words[l.id] ?? []).map(([word, t0, t1]) => ({ w: word, t0, t1 }));
      const text = heard.get(l.id) ?? w.map(x => x.w).join(' ');
      const score = Math.round(textSimilarity(l.expected, text, opts.language) * 1000) / 1000;
      return { id: l.id, heard: text, score, status: score >= ASR_THRESHOLD ? 'ok' : 'mismatch', words: w };
    }),
  };
}
