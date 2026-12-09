// Renderer abstraction: anything that can open a stage folder honouring the page contract
// (window.READY/DUR/EV/TEXTS/render) and turn it into stills, events, reading checks and, later, video.
// Lemo-Opuscar is the first implementation (lemo.ts); another backend can replace it without touching
// projects, templates, the resolver or the runtime.
import type { SoundEvent } from '../runtime/core.js';

export interface RenderSize {
  width: number;
  height: number;
}

export interface EventsFile {
  dur: number;
  ev: SoundEvent[];
}

export interface ReadcheckResult {
  /** true = every on-screen text stays long enough to read. */
  ok: boolean;
  /** false when the renderer could not check (e.g. no TEXTS). */
  checked: boolean;
  lines: string[];
}

export interface RendererCapabilities {
  stills: boolean;
  events: boolean;
  readcheck: boolean;
  /** Renders the whole stage to an intermediate video. */
  video: boolean;
}

export interface VideoOptions {
  fps: number;
  size: RenderSize;
  /** Parallel browser workers (the adapter caps it). */
  workers?: number;
  /** Output MP4 path (H.264 intermediate, no audio). */
  out: string;
}

export interface VideoResult {
  file: string;
  /** Tool output tail (progress lines), for the render report. */
  log: string[];
  ms: number;
}

export interface Renderer {
  readonly name: string;
  readonly capabilities: RendererCapabilities;
  /** Renders JPEG stills at the given times; returns their paths in the same order. */
  stills(stageDir: string, times: number[], outDir: string, size: RenderSize): Promise<string[]>;
  /** Reads window.DUR and window.EV from the page. */
  exportEvents(stageDir: string, size: RenderSize): Promise<EventsFile>;
  /** Checks that every text reported by window.TEXTS stays on screen long enough to read. */
  readcheck(stageDir: string, size: RenderSize): Promise<ReadcheckResult>;
  /** Renders every frame of the stage to an H.264 intermediate (no audio). */
  video(stageDir: string, opts: VideoOptions): Promise<VideoResult>;
}
