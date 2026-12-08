// explainer.bullets — Reel Engine template (api 1). Deterministic: render(g, local) depends only on `local`.

/** @param {import('../../src/runtime/core').SceneContext} ctx */
function create(ctx) {
  const { width: W, height: H, scale } = ctx.frame;
  const { theme, util } = ctx;
  const p = /** @type {{kicker?: string, heading: string, items: string[], numbered?: boolean}} */ (ctx.scene.params);
  const D = ctx.scene.duration;
  const margin = W * theme.layout.margin;
  const gap = theme.layout.gap;
  const fHead = theme.font('heading');
  const fBody = theme.font('body');
  const fKicker = theme.font('label');
  const sHead = theme.style('heading');
  const sBody = theme.style('body');
  const lhHead = sHead.size * (sHead.lineHeight ?? 1.15);
  const lhBody = sBody.size * (sBody.lineHeight ?? 1.35);
  const kicker = p.kicker ? theme.text('label', p.kicker) : '';
  const markerW = (p.numbered ? 64 : 44) * scale;
  const textW = W - 2 * margin - markerW;

  const headLines = util.wrap(fHead, p.heading, W - 2 * margin);
  const items = p.items.map(s => util.wrap(fBody, s, textW));

  // reveal times: first item after the heading, the rest on "next-item" cues or spread evenly
  const reveal = [];
  const first = Math.min(0.9, D * 0.2);
  for (let k = 0; k < items.length; k++) {
    const cue = k === 0 ? undefined : util.cue('next-item', k - 1);
    reveal.push(cue !== undefined ? Math.max(cue, first) : first + (k * (D * 0.6 - first)) / Math.max(1, items.length - 1));
  }
  for (let k = 1; k < reveal.length; k++) reveal[k] = Math.max(reveal[k], reveal[k - 1] + 0.25);

  const kickerH = kicker ? theme.style('label').size * 1.7 : 0;
  const itemsH = items.reduce((h, l) => h + l.length * lhBody + gap * 0.9, 0);
  const blockH = kickerH + headLines.length * lhHead + gap * 1.6 + itemsH;
  const top = Math.max(H * 0.1, (H - blockH) / 2 - H * 0.03);
  const yHead = top + kickerH;
  const yItems = [];
  let y = yHead + headLines.length * lhHead + gap * 1.6;
  for (const l of items) {
    yItems.push(y);
    y += l.length * lhBody + gap * 0.9;
  }

  return {
    render(g, t) {
      g.textBaseline = 'top';
      g.textAlign = 'left';
      if (kicker) {
        g.save();
        g.globalAlpha *= util.seg(t, 0, 0.35);
        g.fillStyle = theme.palette.accent;
        g.font = fKicker;
        g.fillText(kicker, margin, top);
        g.restore();
      }
      g.save();
      g.globalAlpha *= util.seg(t, 0, 0.45);
      g.fillStyle = theme.palette.text;
      g.font = fHead;
      headLines.forEach((l, i) => g.fillText(l, margin, yHead + i * lhHead));
      g.restore();

      items.forEach((lines, k) => {
        const a = util.ease('out', util.seg(t, reveal[k], reveal[k] + 0.45));
        if (a <= 0) return;
        const slide = (1 - a) * 28 * scale;
        g.save();
        g.globalAlpha *= a;
        const yy = yItems[k];
        g.fillStyle = theme.palette.accent;
        if (p.numbered) {
          g.font = fHead;
          g.fillText(String(k + 1), margin + slide, yy - (lhHead - lhBody) / 2);
        } else {
          const r = 9 * scale;
          g.beginPath();
          g.arc(margin + r + slide, yy + lhBody / 2, r, 0, Math.PI * 2);
          g.fill();
        }
        g.fillStyle = theme.palette.text;
        g.font = fBody;
        lines.forEach((l, i) => g.fillText(l, margin + markerW + slide, yy + i * lhBody));
        g.restore();
      });
    },
    events() {
      return reveal.map((t, k) => ({ t, type: 'tick', item: k }));
    },
    texts(t) {
      const out = [{ id: 'heading', text: p.heading, x0: margin, y0: yHead, x1: margin + Math.max(...headLines.map(l => util.measure(fHead, l))), y1: yHead + headLines.length * lhHead }];
      if (kicker) out.push({ id: 'kicker', text: kicker, x0: margin, y0: top, x1: margin + util.measure(fKicker, kicker), y1: top + kickerH });
      items.forEach((lines, k) => {
        if (t < reveal[k]) return;
        const x0 = margin + markerW;
        out.push({ id: `item-${k}`, text: p.items[k], x0, y0: yItems[k], x1: x0 + Math.max(...lines.map(l => util.measure(fBody, l))), y1: yItems[k] + lines.length * lhBody });
      });
      return out;
    },
  };
}

export default { api: 1, create };
