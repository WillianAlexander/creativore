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
  output: { width: number; height: number; fps: number; grain?: number; loudness?: number; container?: 'mp4' };
  theme: string;
  voice: {
    provider: 'kokoro' | 'edge' | 'file';
    voice?: string;
    speed?: number;
    lang?: string;
    fallback?: 'kokoro' | 'edge' | 'none';
    asr?: { enabled?: boolean; model?: string; policy?: 'fail' | 'warn' | 'off' };
  };
  music?: { preset: string; bpm?: number; key?: string; level?: number; duck?: number };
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
