import crypto from 'node:crypto';
import fs from 'node:fs';

export interface PngProfile {
  width: number;
  height: number;
}

export type PngValidation = { ok: true; sha256: string; bytes: number } | { ok: false; reason: string };

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function validatePng(file: string, profile: PngProfile): PngValidation {
  let data: Buffer;
  try {
    data = fs.readFileSync(file);
  } catch {
    return { ok: false, reason: 'cannot read PNG file' };
  }
  if (data.length < signature.length || !data.subarray(0, 8).equals(signature)) return { ok: false, reason: 'invalid PNG signature' };
  let offset = 8;
  let first = true;
  let ended = false;
  while (offset < data.length) {
    if (data.length - offset < 12) return { ok: false, reason: 'truncated PNG chunk' };
    const length = data.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > data.length) return { ok: false, reason: 'PNG chunk exceeds file length' };
    const type = data.toString('ascii', offset + 4, offset + 8);
    if (first) {
      if (type !== 'IHDR' || length !== 13) return { ok: false, reason: 'IHDR must be the first PNG chunk' };
      if (data.readUInt32BE(offset + 8) !== profile.width || data.readUInt32BE(offset + 12) !== profile.height) return { ok: false, reason: 'PNG dimensions do not match profile' };
      first = false;
    }
    if (type === 'IEND') {
      if (length !== 0) return { ok: false, reason: 'invalid IEND chunk' };
      if (end !== data.length) return { ok: false, reason: 'IEND is not the last PNG chunk' };
      ended = true;
      break;
    }
    offset = end;
  }
  if (!ended) return { ok: false, reason: 'PNG has no IEND chunk' };
  return { ok: true, sha256: crypto.createHash('sha256').update(data).digest('hex'), bytes: data.length };
}
