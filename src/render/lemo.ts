// Lemo-Opuscar renderer adapter: calls the library's own tools (core/render/still.mjs, events.mjs, readcheck.mjs)
// as processes, with the library as working directory and the stage folder as the "film". Read-only for the library:
// every output goes to the stage or the requested output folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineConfig } from '../config/config.js';
import { envWithTools } from '../process/env.js';
import { runProcess, type RunResult } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';
import type { EventsFile, ReadcheckResult, RenderSize, Renderer, VideoOptions, VideoResult } from './renderer.js';

const TIMEOUT = 10 * 60_000;

export class LemoRenderer implements Renderer {
  readonly name = 'lemo';
  readonly capabilities = { stills: true, events: true, readcheck: true, video: true };
  private readonly lib: string;
  private readonly node: string;
  private readonly env: NodeJS.ProcessEnv | undefined;

  constructor(opts: { lib: string; node?: string; env?: NodeJS.ProcessEnv }) {
    this.lib = path.resolve(opts.lib);
    this.node = opts.node ?? process.execPath;
    this.env = opts.env;
  }

  static fromConfig(cfg: EngineConfig): LemoRenderer {
    return new LemoRenderer({ lib: cfg.lemo.path, node: cfg.tools.node === 'auto' ? process.execPath : cfg.tools.node, env: envWithTools(cfg) });
  }

  private tool(name: string): string {
    const f = path.join(this.lib, 'core', 'render', name);
    if (!fs.existsSync(f)) throw new EngineError('LEMO_NOT_FOUND', `Lemo tool not found: ${f}`, 'check lemo.path / REEL_LIB with reel doctor');
    return f;
  }

  private run(tool: string, args: string[], timeoutMs = TIMEOUT): Promise<RunResult> {
    return runProcess(this.node, [this.tool(tool), ...args], { cwd: this.lib, timeoutMs, ...(this.env ? { env: this.env } : {}) });
  }

  /** Lemo video.mjs: frames in headless Chromium → x264 segments → lossless concat. Writes only `out` (and its own temporary lock/segments beside it). */
  async video(stageDir: string, o: VideoOptions): Promise<VideoResult> {
    const t0 = Date.now();
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    const workers = Math.max(1, Math.min(6, o.workers ?? Math.max(1, Math.min(6, os.cpus().length - 1))));
    const r = await this.run('video.mjs', [path.resolve(stageDir), '--fps', String(o.fps), '--workers', String(workers), '--size', `${o.size.width}x${o.size.height}`, '--out', path.resolve(o.out)], 3 * 60 * 60_000);
    if (!r.ok || !fs.existsSync(o.out)) this.fail(r, 'video.mjs');
    return { file: path.resolve(o.out), log: (r.stdout + r.stderr).split(/\r?\n/).filter(Boolean).slice(-20), ms: Date.now() - t0 };
  }

  private fail(r: RunResult, what: string): never {
    const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-8).join('\n');
    if (r.spawnError) throw new EngineError('PROCESS_SPAWN_FAILED', `${what}: ${r.spawnError.message}`);
    if (r.timedOut) throw new EngineError('PROCESS_TIMEOUT', `${what}: timed out`);
    throw new EngineError('PROCESS_FAILED', `${what} failed (exit ${r.exitCode})${tail ? `\n${tail}` : ''}`);
  }

  async stills(stageDir: string, times: number[], outDir: string, size: RenderSize): Promise<string[]> {
    if (times.length === 0) return [];
    fs.mkdirSync(outDir, { recursive: true });
    // still.mjs renders the time it is given and names the file t_<time as given>: 5 decimals keep frame times exact
    // (1/24 s = 0.041666…) — rounding to 2 decimals renders a different instant than the video frame
    const ts = times.map(t => t.toFixed(5));
    const r = await this.run('still.mjs', [path.resolve(stageDir), ...ts, '--out', path.resolve(outDir), '--prefix', 't_', '--size', `${size.width}x${size.height}`]);
    if (!r.ok) this.fail(r, 'still.mjs');
    return ts.map(t => path.join(path.resolve(outDir), `t_${t}.jpg`));
  }

  async exportEvents(stageDir: string, size: RenderSize): Promise<EventsFile> {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reel-events-')), 'events.json');
    try {
      const r = await this.run('events.mjs', [path.resolve(stageDir), '--out', out, '--size', `${size.width}x${size.height}`]);
      if (!r.ok) this.fail(r, 'events.mjs');
      return JSON.parse(fs.readFileSync(out, 'utf8')) as EventsFile;
    } finally {
      fs.rmSync(path.dirname(out), { recursive: true, force: true });
    }
  }

  async readcheck(stageDir: string, size: RenderSize): Promise<ReadcheckResult> {
    const r = await this.run('readcheck.mjs', [path.resolve(stageDir), '--size', `${size.width}x${size.height}`]);
    const lines = (r.stdout + r.stderr).split(/\r?\n/).filter(Boolean);
    if (r.exitCode === 0) return { ok: true, checked: true, lines };
    if (r.exitCode === 1) return { ok: false, checked: true, lines };
    if (r.exitCode === 2) return { ok: false, checked: false, lines };
    this.fail(r, 'readcheck.mjs');
  }
}
