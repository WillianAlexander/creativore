// Visual sample times rendered with Renderer.stills(): a poster, one frame every N seconds and one just after each
// scene change (used by the final QC to check audiovisual sync). Every time sits exactly on a frame boundary.

export interface SampleOptions {
  /** Seconds between regular samples. */
  every: number;
  /** Poster position as a fraction of the film. */
  posterAt: number;
  /** Seconds after a scene starts (past the transition) for its sync sample. */
  afterChange: number;
}

export interface SamplePlan {
  poster: number;
  every: Array<{ t: number }>;
  scenes: Array<{ scene: string; t: number }>;
}

export function sampleTimes(scenes: Array<{ id: string; t0: number; t1: number }>, dur: number, fps: number, o: SampleOptions): SamplePlan {
  const lastFrame = Math.max(0, Math.ceil(dur * fps) - 1) / fps;
  const q = (t: number): number => Math.min(lastFrame, Math.max(0, Math.round(t * fps) / fps));
  const every: Array<{ t: number }> = [];
  for (let t = 0; t < dur - 1e-9; t += o.every) every.push({ t: q(t) });
  return {
    poster: q(dur * o.posterAt),
    every,
    scenes: scenes.map(s => ({ scene: s.id, t: q(s.t0 + Math.min(o.afterChange, (s.t1 - s.t0) / 2)) })),
  };
}
