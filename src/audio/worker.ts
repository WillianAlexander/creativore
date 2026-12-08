// Runs the Python audio worker (audio/run.py) with one JSON job and reads its JSON result.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';
import { lemoPython, pythonEnv } from '../voice/providers.js';

export function workerScript(): string {
  // dist/src/audio → repository root → audio/run.py
  return path.resolve(import.meta.dirname, '..', '..', '..', 'audio', 'run.py');
}

export async function runAudioJob<T = Record<string, unknown>>(cfg: EngineConfig, job: Record<string, unknown>, timeoutMs = 30 * 60_000): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-audio-job-'));
  try {
    const jobFile = path.join(dir, 'job.json');
    const resFile = path.join(dir, 'result.json');
    fs.writeFileSync(jobFile, JSON.stringify({ lib: cfg.lemo.path, ...job }));
    const r = await runProcess(lemoPython(cfg), [workerScript(), jobFile, resFile], { env: pythonEnv(cfg), timeoutMs });
    if (!r.ok || !fs.existsSync(resFile)) {
      const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-8).join('\n');
      throw new EngineError('PROCESS_FAILED', `audio worker "${String(job.op)}" failed${r.timedOut ? ' (timeout)' : ` (exit ${r.exitCode})`}${tail ? `\n${tail}` : ''}${r.spawnError ? `\n${r.spawnError.message}` : ''}`);
    }
    return JSON.parse(fs.readFileSync(resFile, 'utf8')) as T;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
