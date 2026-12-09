import fs from 'node:fs';
import path from 'node:path';
import { validateDocument } from '../../contracts/registry.js';
import { AgentError } from '../errors.js';
import { appendLine, writeFileAtomic } from '../store/atomic.js';
import { assertInside, assertNoLinks } from '../store/fsguard.js';
import { validatePng, type PngProfile } from './png.js';

export interface FrameRecord {
  n: number;
  sha256: string;
  bytes: number;
}

function guarded(root: string, target: string): string {
  assertInside(root, target);
  assertNoLinks(root, target);
  return target;
}

export function attemptDir(jobDir: string, n: number): string {
  if (!Number.isInteger(n) || n < 1) throw new RangeError('attempt must be a positive integer');
  const dir = path.join(jobDir, 'work', `attempt-${n}`);
  guarded(jobDir, dir);
  return dir;
}

export function framePath(dir: string, n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > 9999) throw new RangeError('frame number must be between 0 and 9999');
  const file = path.join(dir, 'frames', `frame_${String(n).padStart(4, '0')}.png`);
  guarded(dir, file);
  return file;
}

export function recordFrame(dir: string, n: number, record: Omit<FrameRecord, 'n'>): void {
  const file = path.join(dir, 'frames.jsonl');
  guarded(dir, file);
  fs.mkdirSync(dir, { recursive: true });
  if (!Number.isInteger(n) || n < 0 || !/^[0-9a-f]{64}$/.test(record.sha256) || !Number.isInteger(record.bytes) || record.bytes < 1) throw new TypeError('invalid frame record');
  appendLine(file, JSON.stringify({ n, ...record }));
}

export interface FrameRecords {
  records: Map<number, FrameRecord>;
  malformed: Array<{ line: number; reason: string }>;
}

export function readFrameRecords(dir: string): FrameRecords {
  const file = path.join(dir, 'frames.jsonl');
  guarded(dir, file);
  const records = new Map<number, FrameRecord>();
  const malformed: Array<{ line: number; reason: string }> = [];
  if (!fs.existsSync(file)) return { records, malformed };
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    try {
      const value = JSON.parse(line) as Partial<FrameRecord>;
      if (!Number.isInteger(value.n) || (value.n ?? -1) < 0 || !/^[0-9a-f]{64}$/.test(value.sha256 ?? '') || !Number.isInteger(value.bytes) || (value.bytes ?? 0) < 1) throw new Error('invalid frame record');
      records.set(value.n!, value as FrameRecord);
    } catch (error) {
      malformed.push({ line: index + 1, reason: error instanceof Error ? error.message : 'invalid frame record' });
    }
  });
  return { records, malformed };
}

function writeContract(dir: string, name: string, doc: unknown, kind: 'agentprogress' | 'agentattempt'): void {
  const file = path.join(dir, name);
  guarded(dir, file);
  const result = validateDocument(doc, kind, name);
  if (!result.ok) throw new AgentError('INTEGRITY_FAILED', `${name} is invalid`);
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(doc, null, 2)}\n`);
}

export function writeProgress(dir: string, doc: unknown): void {
  writeContract(dir, 'progress.json', doc, 'agentprogress');
}

export function writeAttempt(dir: string, doc: unknown): void {
  writeContract(dir, 'attempt.json', doc, 'agentattempt');
}

export interface FrameVerification {
  ok: number[];
  missing: number[];
  corrupt: Array<{ n: number; reason: string }>;
  mismatched: Array<{ n: number }>;
}

export function verifyFrames(dir: string, frames: number[], profile: PngProfile): FrameVerification {
  const saved = readFrameRecords(dir).records;
  const result: FrameVerification = { ok: [], missing: [], corrupt: [], mismatched: [] };
  for (const n of [...new Set(frames)].sort((a, b) => a - b)) {
    const file = framePath(dir, n);
    if (!fs.existsSync(file)) {
      result.missing.push(n);
      continue;
    }
    const validation = validatePng(file, profile);
    if (!validation.ok) {
      result.corrupt.push({ n, reason: validation.reason });
      continue;
    }
    const record = saved.get(n);
    if (!record || record.sha256 !== validation.sha256 || record.bytes !== validation.bytes) result.mismatched.push({ n });
    else result.ok.push(n);
  }
  return result;
}
