import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import { loadConfig } from '../src/config/config.js';
import { checkChromium } from '../src/doctor/checks.js';
import { detectLemo } from '../src/lemo/detect.js';
import { LemoRenderer } from '../src/render/lemo.js';
import { resolveProject } from '../src/scenes/resolver.js';
import { runProcess } from '../src/process/runner.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { writeStage } from '../src/stage/stager.js';
import { writePng } from './helpers/agent-png.js';
import { ROOT } from './helpers.js';

const cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
const lemo = detectLemo(cfg.lemo.path);
let skip: string | false = false;

test('media.sequence stages and renders fps and stretch timing through Lemo', { timeout: 300_000 }, async t => {
  if (!lemo.found) skip = `Lemo-Opuscar not found at ${cfg.lemo.path}`;
  else {
    const chromium = await checkChromium(cfg, lemo);
    if (chromium.status !== 'ok') skip = `Chromium not usable: ${chromium.detail}`;
  }
  if (skip) return t.skip(skip);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-media-sequence-'));
  try {
    const projectDir = path.join(work, 'project');
    fs.mkdirSync(path.join(projectDir, 'assets', 'frames'), { recursive: true });
    const assets = [];
    const colors = [24, 72, 128, 192];
    for (let i = 0; i < colors.length; i += 1) {
      const rel = `assets/frames/frame_${String(i + 1).padStart(4, '0')}.png`;
      const file = path.join(projectDir, rel);
      const data = writePng(file, 1280, 720, colors[i]!);
      assets.push({ id: `frame-${String(i + 1).padStart(4, '0')}`, type: 'image', path: rel, sha256: crypto.createHash('sha256').update(data).digest('hex'), license: { id: 'LicenseRef-Generated' }, source: { kind: 'generated', tool: 'media.sequence integration fixture' } });
    }
    const projectId = 'media-sequence-it';
    fs.writeFileSync(path.join(projectDir, 'project.json'), JSON.stringify({
      contract: 'reel.project/v1', id: projectId, title: 'Sequence test', language: 'es', output: { width: 1280, height: 720, fps: 24 }, theme: 'neutral',
      voice: { provider: 'kokoro', voice: 'em_alex', lang: 'es' }, music: { preset: 'none' }, sections: [{ id: 'clip' }],
      narration: [{ id: 'n1', section: 'clip', text: 'Una secuencia visual de prueba.' }], assets,
    }, null, 2));
    fs.writeFileSync(path.join(projectDir, 'scenes.json'), JSON.stringify({
      contract: 'reel.scenes/v1', project: projectId,
      scenes: [{ id: 'sequence', section: 'clip', template: 'media.sequence@^1.0.0', params: { frames: assets.map(a => ({ $asset: a.id })), fps: 24, fit: 'fps' } }],
    }, null, 2));
    const templates = await TemplateRegistry.discover([path.join(ROOT, 'templates')]);
    const resolved = await resolveProject(projectDir, { templates, themesDir: path.join(ROOT, 'themes') });
    assert.equal(resolved.ok, true, JSON.stringify(resolved.issues));
    const stageDir = path.join(work, 'stage');
    writeStage(resolved, stageDir);
    const renderer = new LemoRenderer({ lib: cfg.lemo.path });
    // Lemo serializes these exact frame instants to five decimals.
    const fpsTimes = [0, 1 / 24, 2 / 24, 3 / 24, 0.5];
    const fpsStills = await renderer.stills(stageDir, fpsTimes, path.join(work, 'fps'), { width: 1280, height: 720 });
    assert.equal(fpsStills.length, fpsTimes.length);
    const assertCenterColor = async (still: string, seed: number): Promise<number> => {
      const raw = path.join(work, `${path.basename(still)}.rgb`);
      const decoded = await runProcess(cfg.tools.ffmpeg, ['-y', '-i', still, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw], { timeoutMs: 60_000 });
      assert.equal(decoded.ok, true, decoded.stderr);
      const image = fs.readFileSync(raw);
      const offset = (360 * 1280 + 640) * 3;
      const actual = image.subarray(offset, offset + 3);
      const colorDistance = (value: number): number => {
        const firstChannel = (640 * 3 + 360 + value) & 255;
        return actual.reduce((sum, channel, i) => sum + Math.abs(channel! - ((firstChannel + i) & 255)), 0);
      };
      const observed = colors.map((value, index) => ({ index, distance: colorDistance(value) })).sort((a, b) => a.distance - b.distance)[0]!;
      const expectedDistance = colorDistance(seed);
      assert.ok(expectedDistance <= 96, `${still}: source colour distance ${expectedDistance} exceeds tolerance`);
      return observed.index;
    };
    const fpsExpected = [0, 1, 2, 3, 3];
    const fpsObserved: number[] = [];
    for (const [i, file] of fpsStills.entries()) {
      assert.ok(fs.statSync(file).size > 1000, `${file} rendered`);
      const observed = await assertCenterColor(file, colors[fpsExpected[i]!]!);
      fpsObserved.push(observed);
      assert.equal(observed, fpsExpected[i], `${fpsTimes[i]}s should render frame ${fpsExpected[i]}`);
    }
    const scenesFile = path.join(projectDir, 'scenes.json');
    const scenes = JSON.parse(fs.readFileSync(scenesFile, 'utf8'));
    scenes.scenes[0].params.fit = 'stretch';
    fs.writeFileSync(scenesFile, JSON.stringify(scenes, null, 2));
    const stretch = await resolveProject(projectDir, { templates, themesDir: path.join(ROOT, 'themes') });
    assert.equal(stretch.ok, true, JSON.stringify(stretch.issues));
    const stretchDir = path.join(work, 'stretch-stage');
    writeStage(stretch, stretchDir);
    const duration = stretch.resolved!.dur;
    const stretchTimes = [0];
    const stretchIndices = [0];
    for (let index = 1; index < colors.length; index += 1) {
      const boundary = index * duration / colors.length;
      stretchTimes.push(boundary - 1 / 24, boundary);
      stretchIndices.push(index - 1, index);
    }
    stretchTimes.push(duration - 1 / 24);
    stretchIndices.push(colors.length - 1);
    const stretchStills = await renderer.stills(stretchDir, stretchTimes, path.join(work, 'stretch'), { width: 1280, height: 720 });
    assert.equal(stretchStills.length, stretchTimes.length);
    const stretchObserved: number[] = [];
    for (const [i, file] of stretchStills.entries()) {
      const observed = await assertCenterColor(file, colors[stretchIndices[i]!]!);
      stretchObserved.push(observed);
      assert.equal(observed, stretchIndices[i], `${stretchTimes[i]}s should render frame ${stretchIndices[i]}`);
    }
    console.log(JSON.stringify({
      fps: fpsTimes.map((time, i) => ({ time: Number(time.toFixed(5)), expected: fpsExpected[i], observed: fpsObserved[i] })),
      stretch: stretchTimes.map((time, i) => ({ time: Number(time.toFixed(5)), expected: stretchIndices[i], observed: stretchObserved[i] })),
    }));
  } finally { fs.rmSync(work, { recursive: true, force: true }); }
});
