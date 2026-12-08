"""Music engine: deterministic background beds synthesised from a preset, key, tempo and seed (no samples, no network).

Presets
  ambient-pad   slow chord pad (detuned sines + soft filtered saw), sub root, wide stereo
  soft-pulse    the pad plus a quiet plucked arpeggio on eighth notes
Beds start with a fade-in and end with a fade-out at `dur`.
"""
import numpy as np
from scipy.signal import butter, sosfiltfilt

from . import SR
from .io import write

NOTE = {'C': 0, 'C#': 1, 'DB': 1, 'D': 2, 'D#': 3, 'EB': 3, 'E': 4, 'F': 5, 'F#': 6, 'GB': 6, 'G': 7, 'G#': 8, 'AB': 8, 'A': 9, 'A#': 10, 'BB': 10, 'B': 11}
# progressions as scale degrees (semitones from the tonic) for minor and major keys
PROG = {
    'minor': [[0, 3, 7], [-4, 0, 3], [-2, 2, 5], [-5, -2, 2]],   # i – VI – VII – v
    'major': [[0, 4, 7], [-3, 0, 4], [-7, -3, 0], [-5, -1, 2]],  # I – vi – IV – V
}


def parse_key(key):
    k = (key or 'A minor').strip().split()
    root = NOTE.get(k[0].upper(), 9)
    mode = 'major' if len(k) > 1 and k[1].lower().startswith('maj') else 'minor'
    return root, mode


def mtof(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def lowpass(x, f, order=2):
    return sosfiltfilt(butter(order, f, 'low', fs=SR, output='sos'), x, axis=0)


def pad(dur, bpm, key, seed):
    rng = np.random.default_rng(seed)
    root, mode = parse_key(key)
    n = int(round(dur * SR))
    t = np.arange(n) / SR
    bar = 4 * 60 / bpm
    chord_len = 2 * bar
    out = np.zeros((n, 2))
    base = 57 + root - 9  # chords around A3 for an A tonic
    prog = PROG[mode]
    k = 0
    while k * chord_len < dur + chord_len:
        c0 = k * chord_len
        s = int(max(0, (c0 - .6) * SR))
        e = int(min(n, (c0 + chord_len + .6) * SR))
        if s >= n:
            break
        tt = t[s:e] - c0
        env = np.clip((tt + .6) / 1.2, 0, 1) * np.clip((chord_len + .6 - tt) / 1.2, 0, 1)
        env = np.sin(env * np.pi / 2) ** 2
        for deg in prog[k % len(prog)]:
            f = mtof(base + deg)
            for ch, det in ((0, -0.0025), (1, 0.0025)):
                ph = rng.random() * 2 * np.pi
                tone = np.sin(2 * np.pi * f * (1 + det) * tt + ph) + .25 * np.sin(2 * np.pi * 2 * f * (1 + det) * tt + ph)
                out[s:e, ch] += tone * env * .08
        sub = np.sin(2 * np.pi * mtof(base + prog[k % len(prog)][0] - 12) * tt) * env * .06
        out[s:e, 0] += sub
        out[s:e, 1] += sub
        k += 1
    # slow movement: gentle tremolo, then darken
    out *= (1 + .08 * np.sin(2 * np.pi * t / (bar * 4)))[:, None]
    return lowpass(out, 2400)


def arpeggio(dur, bpm, key, seed):
    root, mode = parse_key(key)
    n = int(round(dur * SR))
    out = np.zeros((n, 2))
    step = 60 / bpm / 2
    base = 69 + root - 9
    prog = PROG[mode]
    chord_len = 8 * 60 / bpm
    pattern = [0, 1, 2, 1, 0, 2, 1, 2]
    i = 0
    while i * step < dur:
        t0 = i * step
        chord = prog[int(t0 // chord_len) % len(prog)]
        f = mtof(base + chord[pattern[i % len(pattern)]])
        d = min(step * 1.8, dur - t0)
        m = int(d * SR)
        s = int(t0 * SR)
        tt = np.arange(m) / SR
        note = np.sin(2 * np.pi * f * tt) * np.exp(-tt / .18) * (.05 if i % 2 == 0 else .035)
        pan = -.3 if i % 2 == 0 else .3
        out[s:s + m, 0] += note[:n - s] * np.cos((pan + 1) * np.pi / 4) * 1.414
        out[s:s + m, 1] += note[:n - s] * np.sin((pan + 1) * np.pi / 4) * 1.414
        i += 1
    return lowpass(out, 5000)


def render(preset, dur, bpm, key, seed):
    if preset == 'ambient-pad':
        x = pad(dur, bpm, key, seed)
    elif preset == 'soft-pulse':
        x = pad(dur, bpm, key, seed) * .8 + arpeggio(dur, bpm, key, seed)
    else:
        raise KeyError(f'unknown music preset {preset!r}; known: ambient-pad, soft-pulse')
    fade_in, fade_out = min(1.5, dur / 4), min(3.0, dur / 3)
    n = len(x)
    g = np.ones(n)
    a, b = int(fade_in * SR), int(fade_out * SR)
    g[:a] = np.linspace(0, 1, a) ** 2
    g[n - b:] *= np.linspace(1, 0, b) ** 2
    x = x * g[:, None]
    peak = float(np.max(np.abs(x)))
    return x / peak * .5 if peak > 0 else x


def run(job):
    x = render(job['preset'], float(job['dur']), float(job.get('bpm', 84)), job.get('key'), int(job.get('seed', 0)))
    write(job['out'], x)
    return {'op': 'music', 'out': job['out'], 'frames': int(len(x)), 'duration': round(len(x) / SR, 6), 'preset': job['preset']}
