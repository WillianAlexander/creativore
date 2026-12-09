// U2: the renderer adapter renders the intermediate video (Lemo video.mjs) and visual samples; metadata via ffprobe.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { checkChromium } from '../src/doctor/checks.js';
import { detectLemo } from '../src/lemo/detect.js';
import { LemoRenderer } from '../src/render/lemo.js';
import { probeMedia } from '../src/render/probe.js';
import { sampleTimes } from '../src/render/samples.js';
import { stageProject } from '../src/stage/stage-project.js';
import { ROOT } from './helpers.js';

let cfg: EngineConfig;
let tmp: string;
let skip: string | false = false;

before(async () => {
  cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  const c = await checkChromium(cfg, detectLemo(cfg.lemo.path));
  if (c.status !== 'ok') skip = `Chromium not usable: ${c.detail}`;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-render-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('sample times: poster, every N seconds and just after each scene change, all on frame boundaries', () => {
  const scenes = [{ id: 'a', t0: 0, t1: 4.1 }, { id: 'b', t0: 4.1, t1: 9.73 }];
  const s = sampleTimes(scenes, 9.73, 24, { every: 3, posterAt: 0.4, afterChange: 0.5 });
  assert.equal(s.poster, Math.round(9.73 * 0.4 * 24) / 24);
  assert.deepEqual(s.every.map(x => x.t), [0, 3, 6, 9]);
  assert.deepEqual(s.scenes.map(x => [x.scene, x.t]), [['a', 0.5], ['b', Math.round(4.6 * 24) / 24]]);
  for (const t of [s.poster, ...s.every.map(x => x.t), ...s.scenes.map(x => x.t)]) assert.equal(Math.abs(t * 24 - Math.round(t * 24)) < 1e-9, true, `${t} on a frame`);
  // a very short scene samples its middle instead of running past its end
  const short = sampleTimes([{ id: 'x', t0: 0, t1: 0.4 }], 0.4, 24, { every: 5, posterAt: 0.5, afterChange: 0.5 });
  assert.ok(short.scenes[0]!.t < 0.4);
});

test('Renderer.video renders the stage to an H.264 intermediate with the project size, fps and duration', { timeout: 600_000 }, async t => {
  if (skip) return t.skip(skip);
  const dir = path.join(tmp, 'tiny');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({
    contract: 'reel.project/v1', id: 'tiny', title: 'Tiny', language: 'en-US', output: { width: 1280, height: 720, fps: 25 }, theme: 'neutral',
    voice: { provider: 'kokoro', voice: 'af_bella' }, timing: { endHold: 0.5 }, sections: [{ id: 'a', duration: 2 }, { id: 'b', duration: 1.5 }], narration: [],
  }));
  fs.writeFileSync(path.join(dir, 'scenes.json'), JSON.stringify({ contract: 'reel.scenes/v1', project: 'tiny', scenes: [
    { id: 'one', section: 'a', template: 'explainer.title', params: { title: 'One' } },
    { id: 'two', section: 'b', template: 'explainer.title', params: { title: 'Two' } },
  ] }));
  const st = await stageProject(cfg, dir, { timing: 'estimate', out: path.join(tmp, 'stage') });
  assert.equal(st.resolve.ok, true, JSON.stringify(st.resolve.issues));
  const doc = st.resolve.resolved!;
  const r = LemoRenderer.fromConfig(cfg);
  assert.equal(r.capabilities.video, true);
  const out = path.join(tmp, 'render', 'video.mp4');
  const res = await r.video(st.stageDir!, { fps: 25, size: { width: 1280, height: 720 }, workers: 2, out });
  assert.equal(res.file, out);
  const m = await probeMedia(cfg, out);
  assert.equal(m.video!.codec, 'h264');
  assert.equal(m.video!.width, 1280);
  assert.equal(m.video!.height, 720);
  assert.equal(m.video!.fps, 25);
  // Lemo encodes JPEG screenshots: the intermediate is full-range 4:2:0 (yuvj420p); the muxer converts it for delivery
  assert.ok(['yuvj420p', 'yuv420p'].includes(m.video!.pixFmt), m.video!.pixFmt);
  assert.ok(Math.abs(m.video!.frames - Math.round(doc.dur * 25)) <= 1, `frames ${m.video!.frames} for ${doc.dur} s`);
  assert.ok(Math.abs(m.video!.duration - doc.dur) <= 1 / 25 + 1e-6, `duration ${m.video!.duration}`);
  assert.equal(m.audio, null, 'intermediate has no audio');
  // the renderer leaves no lock or segment folders behind
  assert.deepEqual(fs.readdirSync(path.dirname(out)).filter(f => f !== 'video.mp4'), []);
});
