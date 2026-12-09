// Media facts via ffprobe: container, video, audio and subtitle streams (packet counts, not a full decode).
import type { EngineConfig } from '../config/config.js';
import { runProcess } from '../process/runner.js';
import { EngineError } from '../shared/errors.js';

export interface MediaFacts {
  format: { name: string; duration: number; size: number; tags: Record<string, string> };
  video: { codec: string; profile: string | null; width: number; height: number; fps: number; pixFmt: string; frames: number; duration: number; startTime: number } | null;
  audio: { codec: string; sampleRate: number; channels: number; duration: number; packets: number; startTime: number; bitRate: number | null } | null;
  subtitles: Array<{ codec: string; language: string | null }>;
}

function rate(r: string | undefined): number {
  if (!r) return 0;
  const [n, d] = r.split('/').map(Number);
  return d ? Math.round((n! / d) * 1000) / 1000 : Number(n);
}

export async function probeMedia(cfg: EngineConfig, file: string): Promise<MediaFacts> {
  const r = await runProcess(cfg.tools.ffprobe, ['-v', 'error', '-count_packets', '-show_format', '-show_streams', '-of', 'json', file], { timeoutMs: 120_000, maxOutputBytes: 16 * 1024 * 1024 });
  if (!r.ok) throw new EngineError('PROCESS_FAILED', `ffprobe cannot read ${file}: ${r.spawnError?.message ?? r.stderr.trim()}`);
  const j = JSON.parse(r.stdout) as { format: Record<string, any>; streams: Array<Record<string, any>> };
  const v = j.streams.find(s => s.codec_type === 'video');
  const a = j.streams.find(s => s.codec_type === 'audio');
  const num = (x: unknown): number => (x === undefined || x === 'N/A' ? NaN : Number(x));
  return {
    format: { name: String(j.format.format_name ?? ''), duration: num(j.format.duration), size: num(j.format.size), tags: (j.format.tags ?? {}) as Record<string, string> },
    video: v ? {
      codec: v.codec_name, profile: v.profile ?? null, width: v.width, height: v.height, fps: rate(v.avg_frame_rate !== '0/0' ? v.avg_frame_rate : v.r_frame_rate),
      pixFmt: v.pix_fmt, frames: num(v.nb_read_packets ?? v.nb_frames), duration: num(v.duration ?? j.format.duration), startTime: num(v.start_time ?? 0),
    } : null,
    audio: a ? {
      codec: a.codec_name, sampleRate: num(a.sample_rate), channels: a.channels, duration: num(a.duration ?? j.format.duration), packets: num(a.nb_read_packets),
      startTime: num(a.start_time ?? 0), bitRate: a.bit_rate ? num(a.bit_rate) : null,
    } : null,
    subtitles: j.streams.filter(s => s.codec_type === 'subtitle').map(s => ({ codec: s.codec_name, language: s.tags?.language ?? null })),
  };
}
