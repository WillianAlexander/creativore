// explainer.stat — Reel Engine template (api 1). Deterministic: render(g, local) depends only on `local`.

/** Locale-independent number formatting (Intl output can differ between browser builds). */
export function formatNumber(x, decimals, format) {
  const [sepThousands, sepDecimal] = format === 'es' ? ['.', ','] : [',', '.'];
  const fixed = Math.abs(x).toFixed(decimals);
  const [int, dec] = fixed.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, sepThousands);
  return (x < 0 ? '-' : '') + grouped + (dec ? sepDecimal + dec : '');
}

/** @param {import('../../src/runtime/core').SceneContext} ctx */
function create(ctx) {
  const { width: W, height: H, scale } = ctx.frame;
  const { theme, util } = ctx;
  const p = /** @type {{value: number, decimals?: number, prefix?: string, suffix?: string, label: string, caption?: string, format?: 'en'|'es'}} */ (ctx.scene.params);
  const D = ctx.scene.duration;
  const decimals = p.decimals ?? 0;
  const fmt = v => `${p.prefix ?? ''}${formatNumber(v, decimals, p.format ?? 'en')}${p.suffix ?? ''}`;
  const finalText = fmt(p.value);
  const fNum = theme.font('display');
  const sNum = theme.style('display');
  const numSize = sNum.size * 1.6;
  const fBig = `${sNum.weight ?? 800} ${numSize}px "${sNum.family}"`;
  const fLabel = theme.font('heading');
  const fCap = theme.font('caption');
  const countEnd = Math.min(1.8, D * 0.5);
  const yNum = H * 0.3;
  const yLabel = yNum + numSize * 1.05;
  const yCap = yLabel + theme.style('heading').size * 1.4;
  const labelLines = util.wrap(fLabel, p.label, W * 0.7);

  return {
    render(g, t) {
      const k = util.ease('out', util.seg(t, 0.2, countEnd));
      g.textBaseline = 'top';
      g.textAlign = 'center';
      g.fillStyle = theme.palette.accent;
      g.font = fBig;
      g.globalAlpha *= util.seg(t, 0, 0.3);
      g.fillText(fmt(p.value * k), W / 2, yNum);
      g.fillStyle = theme.palette.text;
      g.font = fLabel;
      const lh = theme.style('heading').size * 1.2;
      labelLines.forEach((l, i) => g.fillText(l, W / 2, yLabel + i * lh));
      if (p.caption) {
        g.fillStyle = theme.palette.muted;
        g.font = fCap;
        g.fillText(p.caption, W / 2, yCap + (labelLines.length - 1) * lh);
      }
    },
    events() {
      return [{ t: countEnd, type: 'pop' }];
    },
    texts(t) {
      const out = [];
      const wl = Math.max(...labelLines.map(l => util.measure(fLabel, l)));
      const lh = theme.style('heading').size * 1.2;
      out.push({ id: 'label', text: p.label, x0: W / 2 - wl / 2, y0: yLabel, x1: W / 2 + wl / 2, y1: yLabel + lh * labelLines.length });
      // the counting number changes every frame: it is read only once settled
      const wn = util.measure(fBig, finalText);
      out.push({ id: 'value', text: t >= countEnd ? finalText : '…', x0: W / 2 - wn / 2, y0: yNum, x1: W / 2 + wn / 2, y1: yNum + numSize, pass: t < countEnd });
      if (p.caption) {
        const wc = util.measure(fCap, p.caption);
        const y = yCap + (labelLines.length - 1) * lh;
        out.push({ id: 'caption', text: p.caption, x0: W / 2 - wc / 2, y0: y, x1: W / 2 + wc / 2, y1: y + theme.style('caption').size * 1.3 });
      }
      return out;
    },
  };
}

export default { api: 1, create };
