"""SFX engine: renders named effect recipes to WAV with Lemo-Opuscar's procedural foley (core/audio/sfx.py).

Each recipe gets its own seeded noise generator, so a clip's bytes never depend on which other clips were rendered.
"""
import hashlib

import numpy as np

from . import SR
from .io import write

# recipe name → builder(sfx module) → mono float signal at 48 kHz
RECIPES = {
    'soft-whoosh': lambda s: s.lp(s.whoosh(.45, 1.0), 7000) * .7,
    'soft-tick': lambda s: s.lp(s.click(1.5, 1.0), 9000) * .45,
    'soft-pop': lambda s: s.pop(1.0) * .6,
    'soft-ding': lambda s: s.ding(.6),
    'soft-thump': lambda s: s.thump(.8),
    'click': lambda s: s.click(1.0, 1.0),
    'whoosh': lambda s: s.whoosh(.35, 1.0),
    'pop': lambda s: s.pop(1.0),
    'ding': lambda s: s.ding(1.0),
}


def seed_of(name):
    return int.from_bytes(hashlib.sha256(name.encode()).digest()[:8], 'little')


def render(name):
    import sfx  # Lemo-Opuscar core/audio/sfx.py (path added by run.py)
    if sfx.SR != SR:
        raise RuntimeError(f'sfx.py works at {sfx.SR} Hz, engine at {SR} Hz')
    if name not in RECIPES:
        raise KeyError(f'unknown sfx recipe {name!r}; known: {", ".join(sorted(RECIPES))}')
    sfx._rng = np.random.default_rng(seed_of(name))  # deterministic per recipe, independent of render order
    x = np.asarray(RECIPES[name](sfx), dtype='float64')
    peak = float(np.max(np.abs(x))) if x.size else 0.0
    if peak > 0:
        x = x / peak * 0.891  # −1 dBFS: clips are normalised; levels are set by the mixer
    fade = min(len(x), int(.004 * SR))
    if fade:
        x[-fade:] *= np.linspace(1, 0, fade)
    return np.stack([x, x], axis=1)


def run(job):
    out = []
    for item in job['recipes']:
        x = render(item['recipe'])
        write(item['out'], x)
        out.append({'recipe': item['recipe'], 'out': item['out'], 'frames': int(len(x)), 'duration': round(len(x) / SR, 6)})
    return {'op': 'sfx', 'clips': out, 'known': sorted(RECIPES)}
