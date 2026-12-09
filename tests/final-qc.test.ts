// U6: final audiovisual QC on real MP4s built with the muxer from synthetic media. One clean file passes; each defect
// (corrupt/empty file, wrong fps/size, re-encoded or wrong-rate audio, A/V length mismatch, shifted picture, missing or
// altered subtitles, loudness off target) fails its check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadConfig, type EngineConfig } from '../src/config/config.js';
import { finalQc, type FinalQcInput } from '../src/package/qc.js';
import { defaultProfile, muxMp4 } from '../src/package/mux.js';
import { runProcess } from '../src/process/runner.js';
import { ROOT } from './helpers.js';

let cfg: EngineConfig;
let d: string;
let clean: string;
const ff = (args: string[]) => runProcess(cfg.tools.ffmpeg, ['-v', 'error', '-y', ...args], { timeoutMs: 120_000 });
const SRT = '1\n00:00:00,500 --> 00:00:01,400\nPrimera línea.\n\n2\n00:00:01,600 --> 00:00:03,500\nSegunda línea.\n';

async function makeAac(file: string, rate = 48000, seconds = 4, volume = 0.5): Promise<void> {
  // pink-ish noise at a known level: loudness is measurable and the stream is real AAC
  assert.ok((await ff(['-f', 'lavfi', '-i', `anoisesrc=color=pink:duration=${seconds}:sample_rate=${rate}:amplitude=${volume}:seed=7`, '-ac', '2', '-c:a', 'aac', '-b:a', '192k', file])).ok);
}

async function mux(name: string, o: { video?: string; audio?: string; subs?: boolean } = {}): Promise<string> {
  const out = path.join(d, `${name}.mp4`);
  await muxMp4(cfg, {
    video: o.video ?? path.join(d, 'video.mp4'), audio: o.audio ?? path.join(d, 'audio.m4a'),
    ...(o.subs === false ? {} : { subtitles: { file: path.join(d, 'subs.srt'), language: 'es-ES' } }),
    out, fps: 25, size: { width: 1280, height: 720 }, profile: defaultProfile(), metadata: { title: name, language: 'es-ES' },
  });
  return out;
}

function input(mp4: string, over: Partial<FinalQcInput> = {}): FinalQcInput {
  return {
    project: 'qc-test', mp4, dur: 4, fps: 25, size: { width: 1280, height: 720 },
    aac: path.join(d, 'audio.m4a'), loudness: { targetLufs: 0, truePeak: 0, tolerance: 99 },
    subtitles: { enabled: true, srt: path.join(d, 'subs.srt'), language: 'es-ES' },
    samples: [{ scene: 'one', t: 0.8, still: path.join(d, 'still_0.8.png') }, { scene: 'two', t: 2.6, still: path.join(d, 'still_2.6.png') }],
    audioReportOk: true, videoMode: 'encode',
    ...over,
  };
}

const status = (r: Awaited<ReturnType<typeof finalQc>>, id: string) => r.checks.find(c => c.id === id)?.status;

before(async () => {
  cfg = loadConfig(path.join(ROOT, 'engine.config.json'));
  d = fs.mkdtempSync(path.join(os.tmpdir(), 'reel-fqc-'));
  // 4 s intermediate with moving content (testsrc2), full range like Lemo's
  assert.ok((await ff(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuvj420p', path.join(d, 'video.mp4')])).ok);
  // "renderer stills" at the sample times: exact frames of the intermediate
  for (const t of [0.8, 2.6]) assert.ok((await ff(['-i', path.join(d, 'video.mp4'), '-vf', `select=eq(n\\,${Math.round(t * 25)})`, '-frames:v', '1', path.join(d, `still_${t}.png`)])).ok);
  await makeAac(path.join(d, 'audio.m4a'));
  fs.writeFileSync(path.join(d, 'subs.srt'), SRT);
  clean = await mux('clean');
});
after(() => fs.rmSync(d, { recursive: true, force: true }));

test('a clean MP4 passes every check; the report is versioned', { timeout: 300_000 }, async () => {
  const r = await finalQc(cfg, input(clean));
  assert.equal(r.contract, 'reel.finalqc/v1');
  const { schemaValidator } = await import('../src/contracts/registry.js');
  assert.equal(schemaValidator('finalqc', 1)(JSON.parse(JSON.stringify(r))), true);
  assert.deepEqual(r.checks.filter(c => c.status !== 'ok').map(c => `${c.id}: ${c.detail}`), []);
  assert.equal(r.ok, true);
  assert.match(r.sha256!, /^[0-9a-f]{64}$/);
  for (const id of ['exists', 'readable', 'decode', 'container', 'video-codec', 'pixel-format', 'resolution', 'fps', 'frames', 'audio-codec', 'sample-rate', 'channels', 'aac-copied', 'duration', 'start-times', 'sync', 'subtitle-track', 'subtitle-file', 'subtitle-content', 'loudness', 'true-peak', 'audio-report']) {
    assert.ok(r.checks.some(c => c.id === id), `check ${id} present`);
  }
});

test('missing, empty and truncated files fail without crashing', { timeout: 120_000 }, async () => {
  const missing = await finalQc(cfg, input(path.join(d, 'nope.mp4')));
  assert.equal(missing.ok, false);
  assert.equal(status(missing, 'exists'), 'fail');
  fs.writeFileSync(path.join(d, 'empty.mp4'), '');
  assert.equal(status(await finalQc(cfg, input(path.join(d, 'empty.mp4'))), 'size'), 'fail');
  const buf = fs.readFileSync(clean);
  fs.writeFileSync(path.join(d, 'truncated.mp4'), buf.subarray(0, Math.floor(buf.length * 0.6)));
  const tr = await finalQc(cfg, input(path.join(d, 'truncated.mp4')));
  assert.equal(tr.ok, false);
  assert.ok(['readable', 'decode', 'duration', 'frames'].some(id => status(tr, id) === 'fail'), JSON.stringify(tr.checks.filter(c => c.status === 'fail')));
});

test('wrong expectations of fps and resolution fail', { timeout: 120_000 }, async () => {
  assert.equal(status(await finalQc(cfg, input(clean, { fps: 24 })), 'fps'), 'fail');
  assert.equal(status(await finalQc(cfg, input(clean, { size: { width: 1920, height: 1080 } })), 'resolution'), 'fail');
});

test('re-encoded audio and a wrong sample rate are caught', { timeout: 180_000 }, async () => {
  // same audio content, encoded again → different packets
  const re = path.join(d, 'reencoded.mp4');
  assert.ok((await ff(['-i', clean, '-map', '0', '-c:v', 'copy', '-c:s', 'copy', '-c:a', 'aac', '-b:a', '128k', re])).ok);
  assert.equal(status(await finalQc(cfg, input(re)), 'aac-copied'), 'fail');
  await makeAac(path.join(d, 'audio44.m4a'), 44100);
  const m44 = await mux('rate44', { audio: path.join(d, 'audio44.m4a') });
  const r = await finalQc(cfg, input(m44, { aac: path.join(d, 'audio44.m4a') }));
  assert.equal(status(r, 'sample-rate'), 'fail');
});

test('audio and video of different lengths fail the duration check', { timeout: 120_000 }, async () => {
  await makeAac(path.join(d, 'audio2s.m4a'), 48000, 2);
  const m = await mux('short-audio', { audio: path.join(d, 'audio2s.m4a') });
  const r = await finalQc(cfg, input(m, { aac: path.join(d, 'audio2s.m4a') }));
  assert.equal(status(r, 'duration'), 'fail');
});

test('a picture shifted by half a second fails the sync check; the CRF 18 re-encode itself does not', { timeout: 180_000 }, async () => {
  const shifted = path.join(d, 'shifted-video.mp4');
  // same frames, 0.5 s later (first frame held), same length
  assert.ok((await ff(['-i', path.join(d, 'video.mp4'), '-vf', 'tpad=start_duration=0.5:start_mode=clone,trim=duration=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuvj420p', shifted])).ok);
  const m = await mux('shifted', { video: shifted });
  const r = await finalQc(cfg, input(m));
  assert.equal(status(r, 'sync'), 'fail', JSON.stringify(r.checks.find(c => c.id === 'sync')));
  const ok = await finalQc(cfg, input(clean));
  const sync = ok.checks.find(c => c.id === 'sync')!;
  assert.equal(sync.status, 'ok');
  assert.ok((sync.value as Array<{ psnr: number }>).every(v => v.psnr >= 30), JSON.stringify(sync.value));
});

test('subtitles: missing track, missing SRT and altered text are caught; disabled subtitles need no track', { timeout: 180_000 }, async () => {
  const noSubs = await mux('nosubs', { subs: false });
  assert.equal(status(await finalQc(cfg, input(noSubs)), 'subtitle-track'), 'fail');
  assert.equal((await finalQc(cfg, input(noSubs, { subtitles: { enabled: false, srt: null, language: 'es-ES' } }))).ok, true);
  assert.equal(status(await finalQc(cfg, input(clean, { subtitles: { enabled: true, srt: path.join(d, 'missing.srt'), language: 'es-ES' } })), 'subtitle-file'), 'fail');
  fs.writeFileSync(path.join(d, 'other.srt'), SRT.replace('Segunda', 'Tercera'));
  assert.equal(status(await finalQc(cfg, input(clean, { subtitles: { enabled: true, srt: path.join(d, 'other.srt'), language: 'es-ES' } })), 'subtitle-content'), 'fail');
});

test('loudness and true peak are checked against the phase-4 targets; a failed audio report blocks', { timeout: 120_000 }, async () => {
  const r = await finalQc(cfg, input(clean, { loudness: { targetLufs: -30, truePeak: -20, tolerance: 0.5 } }));
  assert.equal(status(r, 'loudness'), 'fail');
  assert.equal(status(r, 'true-peak'), 'fail');
  assert.equal(status(await finalQc(cfg, input(clean, { audioReportOk: false })), 'audio-report'), 'fail');
});
