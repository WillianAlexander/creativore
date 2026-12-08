// Runtime player (browser). Loads data/resolved.json, the theme fonts and the template modules, then exposes the
// page contract every renderer relies on: window.READY, DUR, EV, TEXTS(t), render(t). No network beyond the stage
// folder, no clocks, no LLM: render(t) is a pure function of t.
import {
  applyCase, cameraAt, collectEvents, limitRows, makeThemeApi, makeUtil, mapBox, sceneIndexAt, subtitleAt, transitionAt, wrapText,
  type Matrix, type SceneContext, type SceneData, type SceneInstance, type SoundEvent, type TemplateModule, type TextBox, type ThemeData,
} from './core.js';

interface ResolvedDoc {
  contract: string;
  project: { id: string; title: string; language: string };
  output: { width: number; height: number; fps: number; burnInSubtitles?: boolean; maxSubtitleRows?: number };
  dur: number;
  theme: { id: string; version: string; path: string };
  scenes: SceneData[];
  subtitles: Array<{ t0: number; t1: number; text: string }>;
}

interface ThemeDoc extends ThemeData {
  fonts: Array<{ family: string; asset: string; weight?: string; style?: string }>;
  assets?: Array<{ id: string; path: string }>;
}

declare global {
  interface Window {
    READY?: boolean;
    DUR?: number;
    EV?: SoundEvent[];
    TEXTS?: (t: number) => TextBox[];
    render?: (t: number) => void;
    REEL?: { scenes: string[]; errors: string[] };
  }
}

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`cannot load ${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`cannot load image ${url}`));
    img.src = url;
  });
}

async function main(): Promise<void> {
  const doc = await json<ResolvedDoc>('data/resolved.json');
  if (doc.contract !== 'reel.resolved/v1') throw new Error(`unsupported resolved contract ${doc.contract}`);
  const theme = await json<ThemeDoc>(`${doc.theme.path}/theme.json`);
  const W = doc.output.width;
  const H = doc.output.height;
  const scale = H / 1080;

  const canvas = document.getElementById('reel') as HTMLCanvasElement;
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext('2d', { alpha: false })!;

  // Fonts are shipped with the theme: system fonts differ between machines and would change the pixels.
  const fontAssets = new Map((theme.assets ?? []).map(a => [a.id, a.path]));
  for (const f of theme.fonts) {
    const file = fontAssets.get(f.asset);
    if (!file) throw new Error(`theme font asset "${f.asset}" missing`);
    const face = new FontFace(f.family, `url("${doc.theme.path}/${file}")`, { weight: f.weight ?? '400', style: f.style ?? 'normal' });
    document.fonts.add(await face.load());
  }
  await document.fonts.ready;

  const themeApi = makeThemeApi(theme, scale);
  const measurer = document.createElement('canvas').getContext('2d')!;
  const measure = (font: string, text: string): number => {
    measurer.font = font;
    return measurer.measureText(text).width;
  };
  const modules = new Map<string, TemplateModule>();
  const instances: SceneInstance[] = [];
  for (const s of doc.scenes) {
    let mod = modules.get(s.template.entry);
    if (!mod) {
      const m = (await import(`../${s.template.entry}`)) as { default?: TemplateModule };
      if (!m.default || typeof m.default.create !== 'function') throw new Error(`template ${s.template.id}: default export with create() missing`);
      if (m.default.api !== 1) throw new Error(`template ${s.template.id}: api ${m.default.api} not supported (runtime api 1)`);
      mod = m.default;
      modules.set(s.template.entry, mod);
    }
    const cues = s.cues;
    const ctx: SceneContext = {
      api: 1,
      scene: { id: s.id, duration: s.t1 - s.t0, params: s.params, cues },
      frame: { width: W, height: H, scale },
      theme: themeApi,
      assets: { url: ref => ref.path, image: ref => loadImage(ref.path) },
      util: makeUtil(cues, measure),
    };
    instances.push(await mod.create(ctx));
  }

  const events = collectEvents(doc.scenes, instances.map(i => (i.events ? i.events() : [])));
  const subStyle = theme.typography[theme.subtitles.style] ?? theme.typography.body!;
  const burnIn = doc.output.burnInSubtitles !== false;
  const maxRows = doc.output.maxSubtitleRows ?? 2;

  function drawSubtitle(t: number): void {
    const cue = subtitleAt(doc.subtitles, t);
    if (!burnIn || !cue) return;
    const st = theme.subtitles;
    const size = subStyle.size * scale;
    const lh = size * (subStyle.lineHeight ?? 1.3);
    const pad = (st.padding ?? 16) * scale;
    g.save();
    g.font = `${subStyle.weight ?? 600} ${size}px "${subStyle.family}"`;
    g.textBaseline = 'middle';
    g.textAlign = 'center';
    const maxW = W * (st.maxWidth ?? 0.8);
    const rows = limitRows(wrapText(s => g.measureText(s).width, applyCase(subStyle, cue.text), maxW - 2 * pad), maxRows);
    const boxW = Math.min(maxW, Math.max(...rows.map(r => g.measureText(r).width)) + 2 * pad);
    const boxH = rows.length * lh + 2 * pad * 0.7;
    const y1 = H * (1 - st.bottom);
    if (st.background) {
      g.fillStyle = st.background;
      g.beginPath();
      g.roundRect((W - boxW) / 2, y1 - boxH, boxW, boxH, 10 * scale);
      g.fill();
    }
    g.fillStyle = st.color;
    rows.forEach((r, k) => g.fillText(r, W / 2, y1 - boxH + pad * 0.7 + lh * (k + 0.5)));
    g.restore();
  }

  function sceneFrame(t: number): { i: number; local: number; m: Matrix } | null {
    const i = sceneIndexAt(doc.scenes, t);
    if (i < 0) return null;
    const s = doc.scenes[i]!;
    const local = Math.min(t - s.t0, s.t1 - s.t0 - 1e-6);
    return { i, local, m: cameraAt(s, local, W, H) };
  }

  window.render = (t: number): void => {
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    g.fillStyle = theme.palette.background ?? '#000000';
    g.fillRect(0, 0, W, H);
    const f = sceneFrame(t);
    if (f) {
      const s = doc.scenes[f.i]!;
      const tr = transitionAt(s, t);
      if (tr.alpha > 0 && tr.wipe > 0) {
        g.save();
        if (tr.wipe < 1) {
          g.beginPath();
          g.rect(0, 0, W * tr.wipe, H);
          g.clip();
        }
        g.globalAlpha = tr.alpha;
        g.setTransform(...f.m);
        instances[f.i]!.render(g, f.local);
        g.restore();
      }
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalAlpha = 1;
    drawSubtitle(t);
  };

  window.TEXTS = (t: number): TextBox[] => {
    const f = sceneFrame(t);
    if (!f) return [];
    const inst = instances[f.i]!;
    const s = doc.scenes[f.i]!;
    const boxes = inst.texts ? inst.texts(f.local) : [];
    // ids are scoped per scene so two scenes can reuse "title"
    return boxes.map(b => ({ ...mapBox(b, f.m), id: `${s.id}/${b.id}` }));
  };
  window.DUR = doc.dur;
  window.EV = events;
  window.REEL = { scenes: doc.scenes.map(s => s.id), errors: [] };
  window.render(0);
  window.READY = true;
}

main().catch((e: unknown) => {
  // surface as a page error: Lemo's tools stop with exit 1 instead of rendering blank frames
  window.REEL = { scenes: [], errors: [String((e as Error)?.stack ?? e)] };
  throw e;
});
