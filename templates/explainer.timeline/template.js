// explainer.timeline — Reel Engine template (api 1). Deterministic: render(g, local) depends only on `local`.

/** @param {import('../../src/runtime/core').SceneContext} ctx */
function create(ctx) {
  const { width: W, height: H, scale } = ctx.frame;
  const { theme, util } = ctx;
  const p = /** @type {{heading?: string, events: {year: number, label: string}[], highlight?: number}} */ (ctx.scene.params);
  const D = ctx.scene.duration;
  const margin = W * theme.layout.margin;
  const fHead = theme.font('heading');
  const fYear = theme.font('heading');
  const fLabel = theme.font('caption');
  const sHead = theme.style('heading');
  const sCap = theme.style('caption');
  const events = [...p.events].sort((a, b) => a.year - b.year);
  const n = events.length;
  const x0 = margin + 40 * scale;
  const x1 = W - margin - 40 * scale;
  const axisY = H * 0.55;
  const xs = events.map((_, i) => x0 + ((x1 - x0) * i) / (n - 1));
  const axisEnd = Math.min(1.2, D * 0.25);
  const appear = events.map((_, i) => axisEnd * 0.6 + (i * (D * 0.7 - axisEnd * 0.6)) / Math.max(1, n - 1));
  const hiIndex = p.highlight === undefined ? -1 : events.findIndex(e => e.year === p.highlight);
  const hiAt = util.cue('highlight') ?? (hiIndex >= 0 ? Math.min(D - 0.6, appear[n - 1] + 0.6) : undefined);
  const up = i => i % 2 === 0; // labels alternate above/below the axis to avoid collisions
  const yearH = sHead.size * 1.1;
  const capH = sCap.size * (sCap.lineHeight ?? 1.3);
  const yearY = i => (up(i) ? axisY - 40 * scale - yearH - capH : axisY + 40 * scale);
  const labelY = i => yearY(i) + yearH;
  const headY = H * 0.14;

  return {
    render(g, t) {
      g.textBaseline = 'top';
      if (p.heading) {
        g.save();
        g.globalAlpha *= util.seg(t, 0, 0.4);
        g.fillStyle = theme.palette.text;
        g.font = fHead;
        g.textAlign = 'left';
        g.fillText(p.heading, margin, headY);
        g.restore();
      }
      const grow = util.ease('in-out', util.seg(t, 0, axisEnd));
      g.fillStyle = theme.palette.line ?? theme.palette.muted;
      g.fillRect(x0, axisY - 3 * scale, (x1 - x0) * grow, 6 * scale);
      events.forEach((e, i) => {
        const a = util.ease('out', util.seg(t, appear[i], appear[i] + 0.4));
        if (a <= 0) return;
        const hi = i === hiIndex && hiAt !== undefined ? util.ease('out', util.seg(t, hiAt, hiAt + 0.4)) : 0;
        g.save();
        g.globalAlpha *= a;
        g.fillStyle = hi > 0 ? theme.palette.accent : theme.palette.text;
        g.beginPath();
        g.arc(xs[i], axisY, (10 + 8 * hi) * scale * a, 0, Math.PI * 2);
        g.fill();
        g.fillRect(xs[i] - 1.5 * scale, up(i) ? axisY - 36 * scale : axisY + 12 * scale, 3 * scale, 24 * scale);
        g.textAlign = 'center';
        g.font = fYear;
        g.fillStyle = hi > 0 ? theme.palette.accent : theme.palette.text;
        g.fillText(String(e.year), xs[i], yearY(i));
        g.font = fLabel;
        g.fillStyle = theme.palette.muted;
        g.fillText(e.label, xs[i], labelY(i));
        g.restore();
      });
    },
    events() {
      const ev = appear.map((t, i) => ({ t, type: 'tick', year: events[i].year }));
      if (hiIndex >= 0 && hiAt !== undefined) ev.push({ t: hiAt, type: 'pop', year: events[hiIndex].year });
      return ev;
    },
    texts(t) {
      const out = [];
      if (p.heading) out.push({ id: 'heading', text: p.heading, x0: margin, y0: headY, x1: margin + util.measure(fHead, p.heading), y1: headY + sHead.size * 1.2 });
      events.forEach((e, i) => {
        if (t < appear[i]) return;
        const wy = util.measure(fYear, String(e.year));
        const wl = util.measure(fLabel, e.label);
        out.push({ id: `year-${i}`, text: String(e.year), x0: xs[i] - wy / 2, y0: yearY(i), x1: xs[i] + wy / 2, y1: yearY(i) + yearH });
        out.push({ id: `label-${i}`, text: e.label, x0: xs[i] - wl / 2, y0: labelY(i), x1: xs[i] + wl / 2, y1: labelY(i) + capH });
      });
      return out;
    },
  };
}

export default { api: 1, create };
