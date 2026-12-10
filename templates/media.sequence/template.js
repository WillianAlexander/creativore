// media.sequence — deterministic image-sequence template (api 1).

/** Selects a frame without depending on render order. */
// Renderers ask for frame instants k/fps: video.mjs at full precision, stills (QC samples) rounded to 5 decimals,
// which can land up to 1.2e-4 of a frame below k at 24 fps. A 1e-3 frame margin (~42 µs) maps both to frame k.
const EPSILON = 1e-3;

export function frameIndex(t, { count, fps, fit, offset, duration }) {
  if (count <= 1) return 0;
  if (fit === 'stretch') {
    return Math.min(count - 1, Math.max(0, Math.floor(t / duration * count + EPSILON)));
  }
  const index = Math.floor((t - offset) * fps + EPSILON);
  if (fit === 'loop') return ((index % count) + count) % count;
  return Math.min(count - 1, Math.max(0, index));
}

/** @param {import('../../src/runtime/core').SceneContext} ctx */
async function create(ctx) {
  const p = ctx.scene.params;
  const images = [];
  let size = null;
  for (let i = 0; i < p.frames.length; i += 1) {
    if (p.frames[i].type !== 'image') throw new Error(`media.sequence frame ${i + 1} must be an image`);
  }
  for (let i = 0; i < p.frames.length; i += 1) {
    const ref = p.frames[i];
    let image;
    try { image = await ctx.assets.image(ref); }
    catch (error) { throw new Error(`media.sequence frame ${i + 1} could not be loaded: ${error.message}`); }
    // In the browser this is the real decoded size. The audio stage builds scenes in Node (src/audio/events.ts)
    // with a stub loader that only has width/height, so fall back to those there.
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!(width > 0 && height > 0)) throw new Error(`media.sequence frame ${i + 1} has zero dimensions`);
    if (size && (width !== size.width || height !== size.height)) throw new Error(`media.sequence frame ${i + 1} dimensions do not match frame 1`);
    size = { width, height };
    images.push(image);
  }

  const W = ctx.frame.width;
  const H = ctx.frame.height;
  const getIndex = t => frameIndex(t, { count: images.length, fps: p.fps ?? 24, fit: p.fit ?? 'fps', offset: p.offset ?? 0, duration: ctx.scene.duration });
  return {
    render(g, t) {
      const image = images[getIndex(t)];
      const sw = image.naturalWidth || image.width;
      const sh = image.naturalHeight || image.height;
      const sourceRatio = sw / sh;
      const targetRatio = W / H;
      if (p.scale === 'cover') {
        if (sourceRatio > targetRatio) {
          const crop = sh * targetRatio;
          g.drawImage(image, (sw - crop) / 2, 0, crop, sh, 0, 0, W, H);
        } else {
          const crop = sw / targetRatio;
          g.drawImage(image, 0, (sh - crop) / 2, sw, crop, 0, 0, W, H);
        }
      } else {
        const scale = Math.min(W / sw, H / sh);
        const width = sw * scale;
        const height = sh * scale;
        g.drawImage(image, (W - width) / 2, (H - height) / 2, width, height);
      }
    },
    texts() { return []; },
  };
}

export default { api: 1, create };
