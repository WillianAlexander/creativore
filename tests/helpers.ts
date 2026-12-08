// Test helpers: fixture paths and a throwaway copy of a fixture project that a test may mutate.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const FIXTURES = path.join(ROOT, 'tests', 'fixtures');
export const FIXTURE_TEMPLATES = path.join(FIXTURES, 'templates');

export interface TempProject {
  dir: string;
  project: Record<string, any>;
  scenes: Record<string, any>;
  /** Writes the (mutated) documents back. */
  save(): void;
  cleanup(): void;
}

export function tempProject(fixture: string): TempProject {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `reel-${fixture}-`));
  fs.cpSync(path.join(FIXTURES, 'projects', fixture), dir, { recursive: true });
  const t: TempProject = {
    dir,
    project: JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8')),
    scenes: JSON.parse(fs.readFileSync(path.join(dir, 'scenes.json'), 'utf8')),
    save() {
      fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(t.project, null, 2));
      fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify(t.scenes, null, 2));
    },
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
  return t;
}

/** Snapshot of every file's bytes under a folder, to prove validation never writes. */
export function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const p = path.join(f.parentPath, f.name);
    out.set(path.relative(dir, p), fs.readFileSync(p).toString('base64'));
  }
  return out;
}
