// Minimal RIFF/WAVE header reader: sample rate, channels, bit depth and exact duration from the data chunk.
import fs from 'node:fs';

export interface WavInfo {
  sampleRate: number;
  channels: number;
  bitsPerSample: number;
  format: number;
  dataBytes: number;
  duration: number;
}

function inspectWav(file: string, size: number, read: (b: Buffer, at: number) => void, strict = false): WavInfo {
    const head = Buffer.alloc(12);
    read(head, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') throw new Error(`${file} is not a RIFF/WAVE file`);
    if (strict && (size < 12 || head.readUInt32LE(4) + 8 !== size)) throw new Error(`${file}: RIFF size mismatch`);
    let pos = 12;
    let fmt: Omit<WavInfo, 'dataBytes' | 'duration'> | null = null;
    const chunk = Buffer.alloc(8);
    while (pos + 8 <= size) {
      read(chunk, pos);
      const id = chunk.toString('ascii', 0, 4);
      let len = chunk.readUInt32LE(4);
      if (strict && (pos + 8 + len + (len % 2) > size || (id === 'fmt ' && len < 16))) throw new Error(`${file}: invalid chunk length`);
      if (id === 'fmt ') {
        const b = Buffer.alloc(Math.min(len, 40));
        read(b, pos + 8);
        let format = b.readUInt16LE(0);
        if (format === 0xfffe && b.length >= 26) format = b.readUInt16LE(24); // WAVE_FORMAT_EXTENSIBLE: sub-format
        fmt = { format, channels: b.readUInt16LE(2), sampleRate: b.readUInt32LE(4), bitsPerSample: b.readUInt16LE(14) };
      } else if (id === 'data') {
        if (!fmt) throw new Error(`${file}: data chunk before fmt chunk`);
        // streamed WAVs may declare 0xFFFFFFFF; trust the file size then
        if (len === 0xffffffff || pos + 8 + len > size) len = size - pos - 8;
        const frameBytes = (fmt.bitsPerSample / 8) * fmt.channels;
        if (strict && (fmt.format !== 1 || frameBytes <= 0 || !fmt.sampleRate || len % frameBytes !== 0 || len === 0)) throw new Error(`${file}: invalid PCM data`);
        return { ...fmt, dataBytes: len, duration: frameBytes > 0 ? len / frameBytes / fmt.sampleRate : 0 };
      }
      pos += 8 + len + (len % 2);
    }
    throw new Error(`${file}: no data chunk`);
}

export function readWavInfo(file: string): WavInfo {
  const fd = fs.openSync(file, 'r');
  try {
    return inspectWav(file, fs.fstatSync(fd).size, (b, at) => { fs.readSync(fd, b, 0, b.length, at); });
  } finally {
    fs.closeSync(fd);
  }
}

/** Inspect the exact verified bytes; unlike the regular reader, reject a truncated stream. */
export function readVerifiedWav(bytes: Buffer): WavInfo {
  return inspectWav('reused WAV', bytes.length, (b, at) => { bytes.copy(b, 0, at, at + b.length); }, true);
}
