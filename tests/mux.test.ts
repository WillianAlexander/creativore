// U5: FFmpeg muxer on real synthetic media: H.264 encode (CRF 18, yuv420p BT.709) or copy, AAC stream copy proven by
// compressed-packet hashes, selectable mov_text subtitles, metadata, durations kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { muxMp4, streamHash, defaultProfile } from '../src/package/mux.js';
import { probeMedia } from '../src/render/probe.js';
import { runProcess } from '../src/process/runner.js';
import { ROOT } from './helpers.js';

let cfg: EngineConfig;
let d: string;
const ff = (args: string[]) => runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', ...args], { timeoutMs: 120_000 });

before(async () => {
  cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-mux-'));
  // intermediate like Lemo's: H.264, full-range yuvj420p, 25 fps, 3 s, no audio
  assert.ok((await ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '14', '-pix_fmt', 'yuvj420p', path.join(d, 'video.mp4')])).ok);
  // phase-4-like delivery audio: AAC 48 kHz stereo, 3 s
  assert.ok((await ff(['-f', 'lavfi', '-i', 'sine=f=440:d=3:sample_rate=48000', '-ac', '2', '-c:a', 'aac', '-b:a', '192k', path.join(d, 'audio.m4a')])).ok);
  fs.writeFileSync(path.join(d, 'subs.srt'), '1\n00:00:00,500 --> 00:00:01,400\n¿Pueden pensar las máquinas?\n\n2\n00:00:01,600 --> 00:00:02,900\nSegunda línea.\n');
});
after(() => fs.rmSync(d, { recursive: true, force: true }));

test('encode mode: H.264 CRF 18 yuv420p BT.709, AAC copied bit-exact, mov_text subtitles, metadata, durations kept', { timeout: 120_000 }, async () => {
  const out = path.join(d, 'encode.mp4');
  const res = await muxMp4(cfg, {
    video: path.join(d, 'video.mp4'), audio: path.join(d, 'audio.m4a'), subtitles: { file: path.join(d, 'subs.srt'), language: 'es-ES' },
    out, fps: 25, size: { width: 1280, height: 720 }, profile: defaultProfile(), metadata: { title: 'Prueba', comment: 'reel-engine test', language: 'es-ES' },
  });
  assert.equal(res.file, out);
  const m = await probeMedia(cfg, out);
  assert.equal(m.video!.codec, 'h264');
  assert.equal(m.video!.profile, 'High');
  assert.equal(m.video!.pixFmt, 'yuv420p');
  assert.equal(m.video!.fps, 25);
  assert.equal(m.video!.width, 1280);
  assert.equal(m.video!.frames, 75);
  assert.equal(m.audio!.codec, 'aac');
  assert.equal(m.audio!.sampleRate, 48000);
  assert.equal(m.audio!.channels, 2);
  assert.deepEqual(m.subtitles, [{ codec: 'mov_text', language: 'spa' }]);
  assert.equal(m.format.tags.title, 'Prueba');
  assert.ok(Math.abs(m.format.duration - 3) < 0.05, `duration ${m.format.duration}`);
  // the AAC was copied, not re-encoded: identical compressed packets
  assert.equal(await streamHash(cfg, out, 'a'), await streamHash(cfg, path.join(d, 'audio.m4a'), 'a'));
  assert.equal(res.audioCopied, true);
  // subtitles extracted from the MP4 equal the source
  const back = path.join(d, 'back.srt');
  assert.ok((await ff(['-i', out, '-map', '0:s:0', back])).ok);
  const norm = (s: string) => s.replace(/\r/g, '').trim();
  assert.equal(norm(fs.readFileSync(back, 'utf8')), norm(fs.readFileSync(path.join(d, 'subs.srt'), 'utf8')));
  // colour tags for general playback
  const c = await runProcess(cfg.tools.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_range,color_space,color_primaries,color_transfer', '-of', 'csv=p=0', out]);
  assert.equal(c.stdout.trim(), 'tv,bt709,bt709,bt709');
});

test('copy mode keeps the intermediate video stream bit-exact; without subtitles there is no subtitle track', { timeout: 120_000 }, async () => {
  const out = path.join(d, 'copy.mp4');
  await muxMp4(cfg, {
    video: path.join(d, 'video.mp4'), audio: path.join(d, 'audio.m4a'), out, fps: 25, size: { width: 1280, height: 720 },
    profile: { ...defaultProfile(), video: 'copy' }, metadata: { title: 'Copia' },
  });
  assert.equal(await streamHash(cfg, out, 'v'), await streamHash(cfg, path.join(d, 'video.mp4'), 'v'));
  assert.equal(await streamHash(cfg, out, 'a'), await streamHash(cfg, path.join(d, 'audio.m4a'), 'a'));
  const m = await probeMedia(cfg, out);
  assert.deepEqual(m.subtitles, []);
});

test('the muxer refuses missing inputs and never leaves a partial file', { timeout: 60_000 }, async () => {
  const out = path.join(d, 'bad.mp4');
  await assert.rejects(muxMp4(cfg, { video: path.join(d, 'nope.mp4'), audio: path.join(d, 'audio.m4a'), out, fps: 25, size: { width: 1280, height: 720 }, profile: defaultProfile(), metadata: {} }), /not found/);
  assert.equal(fs.existsSync(out), false);
  // an audio input that is not AAC is refused instead of being re-encoded
  assert.ok((await ff(['-f', 'lavfi', '-i', 'sine=d=1', '-c:a', 'pcm_s16le', path.join(d, 'pcm.wav')])).ok);
  await assert.rejects(muxMp4(cfg, { video: path.join(d, 'video.mp4'), audio: path.join(d, 'pcm.wav'), out, fps: 25, size: { width: 1280, height: 720 }, profile: defaultProfile(), metadata: {} }), /AAC/);
  assert.equal(fs.readdirSync(d).some(f => f.startsWith('bad.mp4')), false);
});
