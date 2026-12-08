// Runtime core: pure, DOM-free logic shared by the browser player and the Node tests.
// Everything here is deterministic: same inputs → same outputs, no clocks, no global randomness.
// Also defines the template API (v1) types: see docs/TEMPLATE-API.md.

export type Ease = 'linear' | 'smooth' | 'in' | 'out' | 'in-out';

export interface TextStyle {
  family: string;
  size: number;
  weight?: number;
  lineHeight?: number;
  letterSpacing?: number;
  case?: 'none' | 'upper';
}

export interface TextBox {
  id: string;
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** true = not meant to be read in full (readcheck skips it). */
  pass?: boolean;
}

export interface SoundEvent {
  /** Seconds since the scene start (in events()) or since the film start (in window.EV). */
  t: number;
  type: string;
  [k: string]: unknown;
}

export interface ResolvedAssetRef {
  asset: string;
  type: string;
  path: string;
}

export interface SceneData {
  id: string;
  section: string;
  t0: number;
  t1: number;
  template: { id: string; version: string; kind: string; api: number; entry: string };
  params: Record<string, unknown>;
  transition: { in: string; out: string; duration: number };
  camera: { zoom: [number, number]; focus: { x: number; y: number }; focusTo?: { x: number; y: number }; ease: Ease };
  cues: Array<{ t: number; action: string; target?: string }>;
  sfx: 'auto' | 'none' | string[];
}

export interface ThemeData {
  id: string;
  palette: Record<string, string>;
  typography: Record<string, TextStyle>;
  layout: { margin: number; gap?: number; radius?: number };
  subtitles: { style: string; color: string; background?: string; bottom: number; maxWidth?: number; padding?: number };
  motion?: { ease?: Ease; transition?: number };
}

/** What a template receives once, in create(ctx). */
export interface SceneContext {
  api: 1;
  scene: {
    id: string;
    /** Seconds the scene lasts. render() receives local times in [0, duration). */
    duration: number;
    params: Record<string, unknown>;
    /** Cue times are seconds since the scene start. */
    cues: Array<{ t: number; action: string; target?: string }>;
  };
  frame: { width: number; height: number; /** height / 1080: multiply theme px values by it. */ scale: number };
  theme: {
    palette: Record<string, string>;
    layout: { margin: number; gap: number; radius: number };
    /** Text style scaled to the frame, by typography key ("display", "heading", "body", "caption", …). */
    style(name: string): TextStyle;
    /** CSS font shorthand for g.font. */
    font(name: string): string;
    /** Applies the style's case ("upper") to a string. */
    text(name: string, s: string): string;
  };
  assets: {
    /** URL usable by the page for a resolved asset ({asset, type, path}). */
    url(ref: ResolvedAssetRef): string;
    /** Loads an image asset (await it in create). */
    image(ref: ResolvedAssetRef): Promise<CanvasImageSource>;
  };
  util: RuntimeUtil;
}

export interface RuntimeUtil {
  clamp(x: number, a: number, b: number): number;
  lerp(a: number, b: number, t: number): number;
  /** 0→1 as t goes from a to b, clamped. */
  seg(t: number, a: number, b: number): number;
  ease(name: Ease, t: number): number;
  /** Seeded random generator in [0, 1). */
  rng(seed: string | number): () => number;
  /** Width in px of `text` drawn with a CSS font (e.g. ctx.theme.font('body')). Works outside render(). */
  measure(font: string, text: string): number;
  /** Splits text into lines that fit maxWidth with a CSS font. */
  wrap(font: string, text: string, maxWidth: number): string[];
  /** Local time of the n-th cue with this action (0-based), or undefined. */
  cue(action: string, n?: number): number | undefined;
}

/** What create(ctx) returns. */
export interface SceneInstance {
  /** Draws the frame at `local` seconds (0 ≤ local < duration). Must not keep state between calls. */
  render(g: CanvasRenderingContext2D, local: number): void;
  /** Sound/cue events, local times, computed once. */
  events?(): SoundEvent[];
  /** Every text visible at `local`, full text from its first visible frame, boxes in frame pixels. */
  texts?(local: number): TextBox[];
}

export interface TemplateModule {
  api: 1;
  create(ctx: SceneContext): SceneInstance | Promise<SceneInstance>;
}

// ---------------- math ----------------

export const clamp = (x: number, a: number, b: number): number => Math.max(a, Math.min(b, x));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const seg = (t: number, a: number, b: number): number => (b === a ? (t >= b ? 1 : 0) : clamp((t - a) / (b - a), 0, 1));

export function ease(name: Ease, t: number): number {
  const x = clamp(t, 0, 1);
  switch (name) {
    case 'linear': return x;
    case 'in': return x * x * x;
    case 'out': return 1 - Math.pow(1 - x, 3);
    case 'in-out': return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    default: return x * x * (3 - 2 * x); // smooth
  }
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** mulberry32 */
export function rng(seed: string | number): () => number {
  let a = typeof seed === 'number' ? seed >>> 0 : hashString(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------- scheduling ----------------

/** Index of the scene playing at t; the last scene also owns t = dur. -1 before the first scene. */
export function sceneIndexAt(scenes: Array<{ t0: number; t1: number }>, t: number): number {
  for (let i = 0; i < scenes.length; i++) {
    const s = scenes[i]!;
    if (t >= s.t0 && (t < s.t1 || i === scenes.length - 1)) return i;
  }
  return -1;
}

export interface TransitionState {
  /** Opacity of the scene's layer, 0..1. */
  alpha: number;
  /** Visible fraction of the frame width for wipes (1 = all), from the left edge. */
  wipe: number;
}

/** Fade/wipe in at the start, out at the end. 'redraw' behaves as 'fade' in, 'afterglow' as 'fade' out. */
export function transitionAt(scene: Pick<SceneData, 't0' | 't1' | 'transition'>, t: number): TransitionState {
  const dur = scene.t1 - scene.t0;
  const d = Math.min(scene.transition.duration, dur / 2);
  let alpha = 1;
  let wipe = 1;
  if (d > 0) {
    const pin = ease('smooth', seg(t, scene.t0, scene.t0 + d));
    const pout = ease('smooth', seg(t, scene.t1 - d, scene.t1));
    const inKind = scene.transition.in === 'redraw' ? 'fade' : scene.transition.in;
    const outKind = scene.transition.out === 'afterglow' ? 'fade' : scene.transition.out;
    if (inKind === 'fade') alpha *= pin;
    if (outKind === 'fade') alpha *= 1 - pout;
    if (inKind === 'wipe') wipe = Math.min(wipe, pin);
    if (outKind === 'wipe') wipe = Math.min(wipe, 1 - pout);
  }
  return { alpha, wipe };
}

export type Matrix = [number, number, number, number, number, number];

/** Camera transform at scene-local time: zoom about the focus point (fractions of the frame). */
export function cameraAt(scene: Pick<SceneData, 't0' | 't1' | 'camera'>, local: number, W: number, H: number): Matrix {
  const c = scene.camera;
  const p = ease(c.ease, seg(local, 0, scene.t1 - scene.t0));
  const z = lerp(c.zoom[0], c.zoom[1], p);
  const fx = lerp(c.focus.x, c.focusTo?.x ?? c.focus.x, p) * W;
  const fy = lerp(c.focus.y, c.focusTo?.y ?? c.focus.y, p) * H;
  // translate(f) · scale(z) · translate(-f): the focus point stays put while the frame grows around it
  return [z, 0, 0, z, fx * (1 - z), fy * (1 - z)];
}

export function mapBox(b: TextBox, m: Matrix): TextBox {
  const [a, , , d, e, f] = m;
  return { ...b, x0: a * b.x0 + e, y0: d * b.y0 + f, x1: a * b.x1 + e, y1: d * b.y1 + f };
}

export function subtitleAt<T extends { t0: number; t1: number }>(subs: T[], t: number): T | null {
  for (const s of subs) if (t >= s.t0 && t < s.t1) return s;
  return null;
}

/** Greedy word wrap. A single word wider than maxWidth gets its own line. */
export function wrapText(measure: (s: string) => number, text: string, maxWidth: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = '';
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && measure(next) > maxWidth) {
      lines.push(cur);
      cur = w;
    } else {
      cur = next;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

/** Keeps at most maxRows lines by merging the overflow into the last row (the theme's job is to keep cues short). */
export function limitRows(lines: string[], maxRows: number): string[] {
  if (lines.length <= maxRows) return lines;
  return [...lines.slice(0, maxRows - 1), lines.slice(maxRows - 1).join(' ')];
}

/** Absolute, sorted events: one "scene" event per scene start plus template events allowed by the scene's sfx. */
export function collectEvents(scenes: SceneData[], perScene: SoundEvent[][]): SoundEvent[] {
  const out: SoundEvent[] = [];
  scenes.forEach((s, i) => {
    out.push({ t: s.t0, type: 'scene', scene: s.id, transition: s.transition.in });
    if (s.sfx === 'none') return;
    const allowed = s.sfx === 'auto' ? null : new Set(s.sfx);
    for (const e of perScene[i] ?? []) {
      if (allowed && !allowed.has(e.type)) continue;
      if (!(e.t >= 0) || e.t > s.t1 - s.t0) continue;
      out.push({ ...e, t: Math.round((s.t0 + e.t) * 1000) / 1000, scene: s.id });
    }
  });
  return out.sort((a, b) => a.t - b.t);
}

// ---------------- theme helpers ----------------

export function scaleStyle(st: TextStyle, scale: number): TextStyle {
  return { ...st, size: st.size * scale };
}

export function cssFont(st: TextStyle): string {
  return `${st.weight ?? 400} ${Math.round(st.size * 100) / 100}px "${st.family}"`;
}

export function applyCase(st: TextStyle | undefined, s: string): string {
  return st?.case === 'upper' ? s.toLocaleUpperCase() : s;
}

export function makeUtil(cues: SceneContext['scene']['cues'], measure: (font: string, text: string) => number): RuntimeUtil {
  return {
    clamp,
    lerp,
    seg,
    ease,
    rng,
    measure,
    wrap: (font, text, maxWidth) => wrapText(s => measure(font, s), text, maxWidth),
    cue: (action, n = 0) => cues.filter(c => c.action === action)[n]?.t,
  };
}

export function makeThemeApi(theme: ThemeData, scale: number): SceneContext['theme'] {
  const style = (name: string): TextStyle => {
    const st = theme.typography[name] ?? theme.typography.body;
    if (!st) throw new Error(`theme has no typography "${name}"`);
    return scaleStyle(st, scale);
  };
  return {
    palette: theme.palette,
    layout: { margin: theme.layout.margin, gap: (theme.layout.gap ?? 32) * scale, radius: (theme.layout.radius ?? 0) * scale },
    style,
    font: name => cssFont(style(name)),
    text: (name, s) => applyCase(theme.typography[name], s),
  };
}

/** The one way to build a template's context, shared by the browser player and Node (event extraction, tests). */
export function sceneContext(
  scene: Pick<SceneData, 'id' | 't0' | 't1' | 'params' | 'cues'>,
  theme: ThemeData,
  frame: { width: number; height: number },
  io: { measure: (font: string, text: string) => number; image: (ref: ResolvedAssetRef) => Promise<CanvasImageSource> },
): SceneContext {
  const scale = frame.height / 1080;
  return {
    api: 1,
    scene: { id: scene.id, duration: scene.t1 - scene.t0, params: scene.params, cues: scene.cues },
    frame: { width: frame.width, height: frame.height, scale },
    theme: makeThemeApi(theme, scale),
    assets: { url: ref => ref.path, image: io.image },
    util: makeUtil(scene.cues, io.measure),
  };
}
