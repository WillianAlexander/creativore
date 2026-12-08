// explainer.title — Reel Engine template (api 1). Deterministic: render(g, local) depends only on `local`.

/** @param {import('../../src/runtime/core').SceneContext} ctx */
async function create(ctx) {
  const { width: W, height: H } = ctx.frame;
  const { theme, util } = ctx;
  const p = /** @type {{kicker?: string, title: string, subtitle?: string, align?: 'left'|'center', logo?: any}} */ (ctx.scene.params);
  const center = p.align === 'center';
  const margin = W * theme.layout.margin;
  const maxW = W - 2 * margin;

  const fKicker = theme.font('label');
  const fTitle = theme.font('display');
  const fSub = theme.font('body');
  const sTitle = theme.style('display');
  const sSub = theme.style('body');
  const kicker = p.kicker ? theme.text('label', p.kicker) : '';
  const titleLines = util.wrap(fTitle, p.title, maxW);
  const subLines = p.subtitle ? util.wrap(fSub, p.subtitle, maxW * 0.85) : [];
  const lhTitle = sTitle.size * (sTitle.lineHeight ?? 1.1);
  const lhSub = sSub.size * (sSub.lineHeight ?? 1.35);
  const gap = theme.layout.gap;

  // vertical layout, block centred on the frame
  const kickerH = kicker ? theme.style('label').size * 1.6 : 0;
  const blockH = kickerH + titleLines.length * lhTitle + gap * 1.2 + subLines.length * lhSub;
  const top = (H - blockH) / 2 - H * 0.03;
  const yKicker = top;
  const yTitle = top + kickerH;
  const yRule = yTitle + titleLines.length * lhTitle + gap * 0.4;
  const ySub = yRule + gap * 0.8;
  const x = center ? W / 2 : margin;
  const widest = Math.max(...titleLines.map(l => util.measure(fTitle, l)));
  const emphasize = util.cue('emphasize');

  const logo = p.logo ? await ctx.assets.image(p.logo) : null;
  const logoH = 72 * ctx.frame.scale;

  const box = (id, text, font, y, lh, lines) => {
    const w = Math.max(...lines.map(l => util.measure(font, l)));
    const x0 = center ? W / 2 - w / 2 : margin;
    return { id, text, x0, y0: y, x1: x0 + w, y1: y + lh * lines.length };
  };

  return {
    render(g, t) {
      g.textBaseline = 'top';
      g.textAlign = center ? 'center' : 'left';
      if (logo) {
        const a = util.ease('out', util.seg(t, 0, 0.6));
        g.save();
        g.globalAlpha *= a;
        const lw = logoH * ((logo.width || 1) / (logo.height || 1));
        g.drawImage(logo, center ? W / 2 - lw / 2 : margin, H * 0.1, lw, logoH);
        g.restore();
      }
      if (kicker) {
        g.save();
        g.globalAlpha *= util.seg(t, 0, 0.4);
        g.fillStyle = theme.palette.accent;
        g.font = fKicker;
        g.fillText(kicker, x, yKicker);
        g.restore();
      }
      const rise = 1 - util.ease('out', util.seg(t, 0.1, 0.8));
      g.save();
      g.globalAlpha *= util.seg(t, 0.1, 0.5);
      g.fillStyle = theme.palette.text;
      g.font = fTitle;
      titleLines.forEach((l, i) => g.fillText(l, x, yTitle + i * lhTitle + rise * 40 * ctx.frame.scale));
      g.restore();

      // accent rule: draws in, then widens on "emphasize"
      const grow = util.ease('in-out', util.seg(t, 0.5, 1.1));
      const extra = emphasize === undefined ? 0 : util.ease('out', util.seg(t, emphasize, emphasize + 0.5));
      const ruleW = Math.min(widest, 180 * ctx.frame.scale) * grow + (widest - 180 * ctx.frame.scale) * Math.max(0, extra);
      if (ruleW > 0) {
        g.fillStyle = theme.palette.accent;
        const rx = center ? W / 2 - ruleW / 2 : margin;
        g.fillRect(rx, yRule, ruleW, 8 * ctx.frame.scale);
      }
      if (subLines.length) {
        g.save();
        g.globalAlpha *= util.seg(t, 0.7, 1.2);
        g.fillStyle = theme.palette.muted;
        g.font = fSub;
        subLines.forEach((l, i) => g.fillText(l, x, ySub + i * lhSub));
        g.restore();
      }
    },
    events() {
      return [{ t: 0.1, type: 'whoosh' }];
    },
    texts(t) {
      const out = [];
      if (kicker && t >= 0) out.push(box('kicker', kicker, fKicker, yKicker, kickerH, [kicker]));
      if (t >= 0.1) out.push(box('title', p.title, fTitle, yTitle, lhTitle, titleLines));
      if (subLines.length && t >= 0.7) out.push(box('subtitle', p.subtitle, fSub, ySub, lhSub, subLines));
      return out;
    },
  };
}

export default { api: 1, create };
