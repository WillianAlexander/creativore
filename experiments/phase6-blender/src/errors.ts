export type BlenderErrorCode = 'CONFIG_INVALID' | 'BLENDER_NOT_FOUND' | 'RENDER_FAILED' | 'RENDER_TIMEOUT' | 'CANCELLED' | 'FRAMES_MISSING' | 'FRAMES_CORRUPT' | 'ENCODE_FAILED';
export class BlenderExperimentError extends Error {
  constructor(readonly code: BlenderErrorCode, message: string) { super(message); this.name = 'BlenderExperimentError'; }
}
