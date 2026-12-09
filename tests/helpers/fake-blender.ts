import fs from 'node:fs';
import path from 'node:path';

const marker = process.argv.indexOf('--config');
const file = process.argv[marker + 1];
if (!file) throw new Error('missing --config argument');
const config = JSON.parse(fs.readFileSync(file, 'utf8'));
const profile = config.profile;
const outDir = config.outDir;
const mode = process.env.FAKE_BLENDER_MODE ?? 'ok';
fs.mkdirSync(outDir, { recursive: true });

function png(width: number, height: number): Buffer {
  const header = Buffer.alloc(25);
  header.writeUInt32BE(13, 0);
  header.write('IHDR', 4);
  header.writeUInt32BE(width, 8);
  header.writeUInt32BE(height, 12);
  header[16] = 8;
  header[17] = 2;
  const largeChunk = mode === 'huge-frame'
    ? Buffer.concat([Buffer.from([0, 80, 0, 0, 73, 68, 65, 84]), Buffer.alloc(5 * 1024 * 1024), Buffer.alloc(4)])
    : Buffer.alloc(0);
  const end = Buffer.from([0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), header, largeChunk, end]);
}

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  if (mode === 'ignore-sigterm') process.on('SIGTERM', () => {});
  process.stdout.write(`REEL_READY ${JSON.stringify({ blender: 'fake-4.5.17' })}\n`);
  let count = 0;
  for (const n of config.frames) {
    if (mode.startsWith('hang-after-frame-') && count >= Number(mode.split('-').at(-1))) await new Promise(() => setInterval(() => {}, 1000));
    const delay = mode === 'slow' ? 300 : Number(process.env.FAKE_BLENDER_DELAY_MS ?? 0);
    if (delay > 0) await wait(delay);
    const width = mode === 'wrong-size' ? profile.width + 1 : profile.width;
    const final = path.join(outDir, `frame_${String(n).padStart(4, '0')}.png`);
    const partial = `${final.slice(0, -4)}.partial.png`;
    const bytes = png(width, profile.height);
    fs.writeFileSync(partial, mode === `corrupt-frame-${n}` ? bytes.subarray(0, 20) : bytes);
    fs.renameSync(partial, final);
    process.stdout.write(`REEL_FRAME ${n} 1\n`);
    count += 1;
    if (mode === `exit-3-after-frame-${n}`) process.exit(3);
    if (mode === 'ignore-sigterm' && count === 1) await new Promise(() => setInterval(() => {}, 1000));
  }
  process.stdout.write(`REEL_DONE ${JSON.stringify({ frames: count })}\n`);
}

void main();
