// Scene sound events computed in Node, without rendering: each template module is loaded and asked for its
// events() exactly as the browser player does (same context builder, same collectEvents), with a deterministic text
// measurer. Events must not depend on pixel-exact text metrics (template API rule); an integration test compares this
// list with the renderer's window.EV.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Resolved } from '../contracts/types.js';
import { collectEvents, sceneContext, type SceneData, type SoundEvent, type TemplateModule, type ThemeData } from '../runtime/core.js';
import type { TemplateRegistry } from '../templates/registry.js';

/** Width estimate: 0.55 × font size per character (only used for layout inside create(), never for events). */
export function approxMeasure(font: string, text: string): number {
  const px = parseFloat(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? '16');
  return text.length * px * 0.55;
}

export async function extractEvents(resolved: Resolved, templates: TemplateRegistry, theme: ThemeData): Promise<SoundEvent[]> {
  const modules = new Map<string, TemplateModule>();
  const perScene: SoundEvent[][] = [];
  for (const s of resolved.scenes) {
    const look = templates.get(`${s.template.id}@${s.template.version}`);
    if (!look.ok) throw new Error(`template ${s.template.id}@${s.template.version}: ${look.message}`);
    const entry = templates.entryPath(look.template);
    let mod = modules.get(entry);
    if (!mod) {
      mod = ((await import(pathToFileURL(entry).href)) as { default: TemplateModule }).default;
      modules.set(entry, mod);
    }
    const inst = await mod.create(sceneContext(s as SceneData, theme, { width: resolved.output.width, height: resolved.output.height }, {
      measure: approxMeasure,
      image: async () => ({ width: 1, height: 1 }) as unknown as CanvasImageSource,
    }));
    perScene.push(inst.events ? inst.events() : []);
  }
  return collectEvents(resolved.scenes as SceneData[], perScene);
}

export function templateDirOf(entry: string): string {
  return path.dirname(entry);
}
