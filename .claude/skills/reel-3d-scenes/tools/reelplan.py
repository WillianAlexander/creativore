# Shared schedule for a 3D film: which shot covers which frames of each section. Pure Python (no bpy), imported by
# both the Blender side (reelkit.py) and the labelling side (overlay.py), so the two can never disagree about a cut.
import json

FPS = 24


def load(timeline_path, film_path):
    with open(timeline_path, encoding='utf-8') as f:
        tl = json.load(f)
    with open(film_path, encoding='utf-8') as f:
        film = json.load(f)
    return tl, film


def when(spec, lines, section_t0, default):
    """A time in seconds on the film clock. spec: {"line": id, "offset": s} or {"at": s from the section start}."""
    if not spec:
        return default
    if 'line' in spec:
        return lines[spec['line']][0] + spec.get('offset', 0.0)
    return section_t0 + spec['at']


def plan(tl, film, fps=FPS):
    """→ ({section: {frames, t0, shots: [{name, f0, f1, t0, label}]}}, {line id: (t0, t1)})"""
    lines = {l['id']: (l['t0'], l['t1']) for l in tl['lines']}
    out = {}
    for s in tl['sections']:
        sid, t0, t1 = s['id'], s['t0'], s['t1']
        specs = film['sections'].get(sid)
        if not specs:
            raise SystemExit(f'film.json has no shots for section "{sid}"')
        total = round((t1 - t0) * fps)
        starts = [t0] + [when(sp.get('cut'), lines, t0, None) for sp in specs[1:]]
        if any(a is None for a in starts):
            raise SystemExit(f'section "{sid}": every shot after the first needs a "cut"')
        bounds = [max(0, min(total, round((a - t0) * fps))) for a in starts] + [total]
        if any(b <= a for a, b in zip(bounds, bounds[1:])):
            raise SystemExit(f'section "{sid}": shot cuts are not increasing: {bounds}')
        out[sid] = {'frames': total, 't0': t0, 'shots': [
            {'name': sp['shot'], 'f0': bounds[i], 'f1': bounds[i + 1], 't0': t0 + bounds[i] / fps, 'label': sp.get('label')}
            for i, sp in enumerate(specs)]}
    return out, lines
