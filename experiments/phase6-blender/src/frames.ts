import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
export interface FrameCheck { missing: number[]; corrupt: Array<{ n: number; reason: string }>; ok: Array<{ n: number; sha256: string; bytes: number }> }
export function framePath(outDir: string, n: number): string { return path.join(outDir, `frame_${String(n).padStart(4, '0')}.png`); }
function inspect(file: string, width: number, height: number): string | null {
  let b: Buffer;
  try { b = fs.readFileSync(file); } catch { return 'unreadable'; }
  if (b.length < 8 || !b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'bad PNG signature';
  let pos = 8, ihdr = false, iend = false;
  while (pos + 12 <= b.length) {
    const len = b.readUInt32BE(pos); if (pos + 12 + len > b.length) return 'truncated PNG chunk';
    const type = b.toString('ascii', pos + 4, pos + 8);
    if (type === 'IHDR') { if (len !== 13) return 'invalid IHDR'; ihdr = true; if (b.readUInt32BE(pos+8) !== width || b.readUInt32BE(pos+12) !== height) return 'wrong dimensions'; }
    if (type === 'IEND') { iend = true; break; }
    pos += len + 12;
  }
  if (!ihdr) return 'missing IHDR'; if (!iend) return 'missing IEND'; return null;
}
export function validateFrames(expected: number[], outDir: string, width: number, height: number): FrameCheck {
  const result: FrameCheck = { missing: [], corrupt: [], ok: [] };
  for (const n of expected) {
    const file = framePath(outDir, n);
    if (!fs.existsSync(file)) { result.missing.push(n); continue; }
    const reason = inspect(file, width, height);
    if (reason) result.corrupt.push({ n, reason });
    else { const data = fs.readFileSync(file); result.ok.push({ n, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length }); }
  }
  return result;
}
export function pendingFrames(expected: number[], outDir: string, width: number, height: number): number[] {
  const checked = validateFrames(expected, outDir, width, height);
  for (const frame of checked.corrupt) { try { fs.unlinkSync(framePath(outDir, frame.n)); } catch {} }
  return [...checked.missing, ...checked.corrupt.map(x => x.n)].sort((a,b) => a-b);
}
