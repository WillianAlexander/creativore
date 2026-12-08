// TypeScript mirrors of the v1 contracts (schemas/v1/*.schema.json). The schemas are the source of truth;
// these types describe data that has already passed schema validation.

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
export type JsonObject = { [k: string]: JsonValue };

export type AssetType = 'image' | 'svg' | 'audio' | 'video' | 'font' | 'data';

export interface License {
  id: string;
  attribution?: string;
  url?: string;
  acceptedTerms?: boolean;
}

export interface Provenance {
  kind: 'own' | 'download' | 'generated' | 'library' | 'derived';
  url?: string;
  author?: string;
  retrievedAt?: string;
  tool?: string;
  from?: string[];
  notes?: string;
}

export interface Asset {
  id: string;
  type: AssetType;
  path: string;
  sha256: string;
  license: License;
  source: Provenance;
  description?: string;
}

export interface ResolvedAsset {
  asset: string;
  type: AssetType;
  path: string;
}

export interface Section {
  id: string;
  title?: string;
  duration?: number;
}

export interface NarrationLine {
  id: string;
  section: string;
  text: string;
  say?: string;
  asr?: string;
  file?: string;
}

export interface Project {
  contract: 'reel.project/v1';
  id: string;
  title: string;
  description?: string;
  language: string;
  output: { width: number; height: number; fps: number; grain?: number; loudness?: number; truePeak?: number; container?: 'mp4' };
  theme: string;
  voice: {
    provider: 'kokoro' | 'edge' | 'file';
    voice?: string;
    speed?: number;
    lang?: string;
    fallback?: 'kokoro' | 'edge' | 'none';
    trimSilence?: boolean;
    asr?: { enabled?: boolean; model?: string; policy?: 'fail' | 'warn' | 'off' };
  };
  music?: { preset: string; bpm?: number; key?: string; level?: number; duck?: number; asset?: string; seed?: number };
  audio?: { sfx?: { enabled?: boolean; level?: number }; ducking?: { enabled?: boolean; attack?: number; release?: number } };
  subtitles?: { burnIn?: boolean; srt?: boolean; maxRows?: number; maxCharsPerRow?: number };
  timing?: {
    sectionLead?: number; lineGap?: number; sectionTail?: number; endHold?: number;
    snapToBar?: boolean; targetDuration?: number; tolerance?: number;
  };
  sections: Section[];
  narration: NarrationLine[];
  content?: JsonObject;
  assets?: Asset[];
  credits?: { extra?: string[] };
}

export interface SceneCue {
  at: string;
  action: string;
  target?: string;
}

export interface Scene {
  id: string;
  section: string;
  from?: string;
  to?: string;
  template: string;
  params?: JsonObject;
  camera?: { move?: 'static' | 'push' | 'pull' | 'pan'; zoom?: [number, number]; focus?: { x: number; y: number }; ease?: string };
  transition?: { in?: string; out?: string; duration?: number };
  cues?: SceneCue[];
  sfx?: 'auto' | 'none' | string[];
}

export interface ScenesDoc {
  contract: 'reel.scenes/v1';
  project: string;
  scenes: Scene[];
}

export interface TemplateManifest {
  contract: 'reel.template/v1';
  id: string;
  version: string;
  api?: 1;
  kind: 'canvas2d' | 'webgl' | 'three';
  title: string;
  description?: string;
  entry: string;
  themes: string[];
  params: JsonObject;
  duration: { fit: 'anchor' | 'fixed'; min?: number; max?: number; seconds?: number };
  emits?: string[];
  cues?: string[];
  texts?: boolean;
  assets?: Asset[];
  license: License;
  author?: string;
}

export interface TextStyle {
  family: string;
  size: number;
  weight?: number;
  lineHeight?: number;
  letterSpacing?: number;
  case?: 'none' | 'upper';
}

export interface ThemeManifest {
  contract: 'reel.theme/v1';
  id: string;
  version: string;
  title: string;
  description?: string;
  palette: { background: string; surface: string; text: string; muted: string; accent: string; [k: string]: string };
  fonts: Array<{ family: string; asset: string; weight?: string; style?: 'normal' | 'italic' }>;
  typography: { display: TextStyle; heading: TextStyle; body: TextStyle; caption: TextStyle; [k: string]: TextStyle };
  layout: { margin: number; gap?: number; radius?: number };
  subtitles: { style: string; color: string; background?: string; bottom: number; maxWidth?: number; padding?: number };
  motion?: { ease?: Ease; transition?: number };
  foley?: Record<string, string>;
  assets?: Asset[];
  license: License;
  author?: string;
}

export type Ease = 'linear' | 'smooth' | 'in' | 'out' | 'in-out';

export interface Timeline {
  contract: 'reel.timeline/v1';
  project: string;
  source: 'estimate' | 'voice';
  dur: number;
  sections: Array<{ id: string; t0: number; t1: number }>;
  lines: Array<{
    id: string; section: string; t0: number; t1: number; text: string;
    words?: Array<{ w: string; t0: number; t1: number; source?: 'asr' | 'interpolated' }>;
    audio?: { file: string; sha256: string; duration: number };
    alignment?: 'asr' | 'partial' | 'approximate';
  }>;
  subtitles: Array<{ t0: number; t1: number; text: string; line?: string }>;
  inputs?: { narration: string; voice?: string };
}

export interface VoiceLine {
  id: string;
  provider: 'kokoro' | 'edge' | 'file';
  voice: string;
  fallbackFrom?: 'kokoro' | 'edge' | 'file';
  key: string;
  file: string;
  sha256: string;
  duration: number;
  sampleRate: number;
  spoken: string;
  model?: string;
  language?: string;
  params?: Record<string, unknown>;
  alignment?: 'asr' | 'partial' | 'approximate';
  cached?: boolean;
  asr?: { status: 'ok' | 'mismatch' | 'skipped'; heard?: string; score?: number };
}

export interface VoiceManifest {
  contract: 'reel.voice/v1';
  project: string;
  inputs: { narration: string; voice: string };
  engine?: { version: string; cacheKey: number };
  lines: VoiceLine[];
  asr?: { enabled: boolean; model?: string; language?: string; policy?: 'fail' | 'warn' | 'off'; mismatches?: number };
}

export interface ResolvedScene {
  id: string;
  section: string;
  t0: number;
  t1: number;
  template: { id: string; version: string; kind: 'canvas2d' | 'webgl' | 'three'; api: number; entry: string };
  params: JsonObject;
  transition: { in: 'cut' | 'fade' | 'wipe' | 'redraw'; out: 'cut' | 'fade' | 'wipe' | 'afterglow'; duration: number };
  camera: { zoom: [number, number]; focus: { x: number; y: number }; focusTo?: { x: number; y: number }; ease: Ease };
  cues: Array<{ t: number; action: string; target?: string }>;
  sfx: 'auto' | 'none' | string[];
}

export interface Resolved {
  contract: 'reel.resolved/v1';
  project: { id: string; title: string; language: string };
  output: { width: number; height: number; fps: number; burnInSubtitles?: boolean; maxSubtitleRows?: number };
  dur: number;
  timelineSource?: 'estimate' | 'voice';
  theme: { id: string; version: string; path: string };
  scenes: ResolvedScene[];
  subtitles: Array<{ t0: number; t1: number; text: string; line?: string }>;
  assets: Array<{ id: string; type: string; path: string }>;
}
