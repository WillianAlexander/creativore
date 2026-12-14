# Labels the Blender frames (frosted-glass panel, top left) and writes them as JPEG.
#   python overlay.py <timeline.json> <film.json> <raw dir> <out dir> <repo root>
# Labels come from film.json (one optional "label" per shot). Frames missing from the raw dir are skipped, so a
# sparse preview render can be labelled too.
import os, sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import reelplan  # noqa: E402

FPS = reelplan.FPS
timeline, film_path, raw, out, root = sys.argv[1:6]
tl, film = reelplan.load(timeline, film_path)
fonts = film.get('labels', {})
display_path = os.path.join(root, fonts.get('display', 'themes/neutral/fonts/Inter.ttf'))
text_path = os.path.join(root, fonts.get('text', 'themes/neutral/fonts/Inter.ttf'))


def display(size, weight='Bold'):
    f = ImageFont.truetype(display_path, size)
    try:
        f.set_variation_by_name(weight)
    except Exception:
        pass
    return f


F_KICK, F_HEAD, F_SUB = display(24), display(48), ImageFont.truetype(text_path, 33)
F_TITLE, F_BIG, F_BIGL = display(70), display(150, 'Black'), display(44)
WHITE, SOFT, ACCENT = (255, 255, 255), (236, 238, 242), (255, 214, 140)
TINT, TINT_K, BLUR = (22, 26, 34), 0.30, 16      # how dark and how frosted the glass is


def ease(x):
    x = max(0.0, min(1.0, x))
    return x * x * (3 - 2 * x)


def chip(rows, x=84, y=72, pad=30, gap=10):
    """rows: [(text, font, colour, letter spacing)]. Returns (rect, mask, text layer) for a glass panel."""
    probe = ImageDraw.Draw(Image.new('RGBA', (8, 8)))

    def width(t, f, sp):
        return probe.textlength(t, font=f) + sp * max(0, len(t) - 1)
    hs = [f.size * 1.16 for _, f, _, _ in rows]
    w = int(max(width(t, f, sp) for t, f, _, sp in rows)) + 2 * pad
    h = int(sum(hs) + gap * (len(rows) - 1)) + 2 * pad
    rect = (x, y, x + w, y + h)
    mask = Image.new('L', (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, w - 1, h - 1), 22, fill=255)
    text = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    shadow = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    d, ds = ImageDraw.Draw(text), ImageDraw.Draw(shadow)
    d.rounded_rectangle((0, 0, w - 1, h - 1), 22, outline=(255, 255, 255, 90), width=2)
    cy = pad
    for (t, f, c, sp), hh in zip(rows, hs):
        cx = pad
        for ch in t:
            ds.text((cx + 1, cy + 2), ch, font=f, fill=(0, 0, 0, 150))
            d.text((cx, cy), ch, font=f, fill=(*c, 255))
            cx += probe.textlength(ch, font=f) + sp
        cy += hh + gap
    text = Image.alpha_composite(shadow.filter(ImageFilter.GaussianBlur(3)), text)
    return rect, mask, text


def build(label):
    """A label spec from film.json → a glass chip. Styles: step (default), title, stat."""
    style = label.get('style', 'step')
    titles = label['title'] if isinstance(label['title'], list) else [label['title']]
    if style == 'title':
        rows = [(label['kicker'], F_KICK, ACCENT, 3)] if label.get('kicker') else []
        return chip(rows + [(t, F_TITLE, WHITE, 1) for t in titles], gap=2)
    if style == 'stat':
        rows = [(t, F_BIG, WHITE, 2) for t in titles]
        rows += [(label['kicker'], F_BIGL, WHITE, 1)] if label.get('kicker') else []
        rows += [(label['sub'], F_SUB, SOFT, 0)] if label.get('sub') else []
        return chip(rows, y=60, gap=4)
    rows = [(label['kicker'], F_KICK, ACCENT, 3)] if label.get('kicker') else []
    rows += [(t, F_HEAD, WHITE, 1) for t in titles]
    rows += [(label['sub'], F_SUB, SOFT, 0)] if label.get('sub') else []
    return chip(rows)


def glass(im, chip_, a):
    rect, mask, text = chip_
    region = im.crop(rect).filter(ImageFilter.GaussianBlur(BLUR))
    region = Image.blend(region, Image.new('RGB', region.size, TINT), TINT_K)
    m = mask if a >= 0.999 else mask.point(lambda v: int(v * a))
    im.paste(region, rect[:2], m)
    t = text if a >= 0.999 else Image.merge('RGBA', (*text.split()[:3], text.split()[3].point(lambda v: int(v * a))))
    im.paste(t, rect[:2], t)


def main():
    sections, lines = reelplan.plan(tl, film, FPS)
    total = 0
    for sid, sec in sections.items():
        os.makedirs(os.path.join(out, sid), exist_ok=True)
        shots = []
        for sh in sec['shots']:
            lb = sh['label']
            if not lb:
                continue
            appear = lb.get('appear', 0.2)
            if 'appearAt' in lb:
                appear = reelplan.when(lb['appearAt'], lines, sec['t0'], sh['t0']) - sh['t0']
            shots.append((sh['f0'], sh['f1'], build(lb), appear, bool(lb.get('hold'))))
        for f in range(sec['frames']):
            src = os.path.join(raw, sid, f'{f + 1:04d}.png')
            if not os.path.exists(src):
                continue
            im = Image.open(src).convert('RGB')
            for f0, f1, chip_, appear, hold in shots:
                if not (f0 <= f < f1):
                    continue
                a = ease(((f - f0) / FPS - appear) / 0.45) * (1.0 if hold else ease(((f1 - 1 - f) / FPS) / 0.35))
                if a > 0:
                    glass(im, chip_, a)
            im.save(os.path.join(out, sid, f'{f + 1:04d}.jpg'), quality=92, subsampling=0)
            total += 1
    print('frames', total)


main()
