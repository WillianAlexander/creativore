"""Mixer: places tracks on three buses (plus an optional bed), levels them, ducks music under narration, writes
stems and a premix.

Levels: narration is set so the RMS of its speech parts is `buses.narration.targetRmsDb`; music and effects are set
relative to that. Ducking is a sidechain from the narration's speech activity with attack/release smoothing; its
real effect is measured (music RMS during speech vs outside) and reported. The premix keeps ≥ 1 dB of headroom
(a uniform gain, reported) so the intermediate WAV never clips; loudness is set later by mastering.

The bed bus exists only when the job names it (`buses.bed`): continuous sound that stays under the narration at a
fixed level relative to it, such as a clip's own sound under a new voice-over. It is not ducked.
"""
import numpy as np
from scipy.ndimage import maximum_filter1d

from . import SR
from .io import db, read, rms, undb, write


def place(buf, x, at, gain, pan, fade_in, fade_out, until):
    s = int(round(at * SR))
    if until is not None:
        x = x[:max(0, int(round((until - at) * SR)))]
    if fade_in > 0:
        a = min(len(x), int(fade_in * SR))
        x = x.copy()
        x[:a] *= np.linspace(0, 1, a)[:, None]
    if fade_out > 0:
        b = min(len(x), int(fade_out * SR))
        x = x.copy() if fade_in <= 0 else x
        x[len(x) - b:] *= np.linspace(1, 0, b)[:, None]
    if s >= len(buf) or len(x) == 0:
        return
    e = min(len(buf), s + len(x))
    l, r = np.cos((pan + 1) * np.pi / 4) * 1.4142, np.sin((pan + 1) * np.pi / 4) * 1.4142
    buf[s:e, 0] += x[:e - s, 0] * gain * l
    buf[s:e, 1] += x[:e - s, 1] * gain * r


def loop_to(x, n):
    if len(x) >= n:
        return x[:n]
    reps = int(np.ceil(n / len(x)))
    return np.tile(x, (reps, 1))[:n]


def activity(x, threshold_db=-40.0, hold=.15):
    """Speech activity 0/1 per sample from a 10 ms envelope, held to bridge short gaps between words."""
    mono = np.abs(x).max(axis=1)
    env = maximum_filter1d(mono, size=int(.01 * SR))
    act = (env > undb(threshold_db)).astype('float64')
    return maximum_filter1d(act, size=max(1, int(hold * SR)))


def smooth(act, attack, release):
    """One-pole attack/release follower (deterministic, vectorised in blocks of 1 ms)."""
    step = int(SR / 1000)
    blocks = act[::step]
    a = np.exp(-1 / (attack * 1000))
    r = np.exp(-1 / (release * 1000))
    out = np.empty_like(blocks)
    y = 0.0
    for i, v in enumerate(blocks):
        c = a if v > y else r
        y = c * y + (1 - c) * v
        out[i] = y
    return np.repeat(out, step)[:len(act)] if len(out) * step >= len(act) else np.pad(np.repeat(out, step), (0, len(act) - len(out) * step), mode='edge')


def run(job):
    n = int(round(float(job['dur']) * SR))
    buses = {k: np.zeros((n, 2)) for k in ('narration', 'music', 'sfx', 'bed')}
    sources = {}
    report = {'tracks': 0, 'skipped': []}
    for tr in job['tracks']:
        src = tr['source']
        if src not in sources:
            sources[src] = read(job['sources'][src])
        x = sources[src]
        if tr['bus'] == 'music' and tr.get('until') is not None:  # only music loops; a bed ends with its source
            x = loop_to(x, int(round((tr['until'] - tr['at']) * SR)))
        place(buses[tr['bus']], x, tr['at'], undb(tr['gainDb']), tr.get('pan', 0.0), tr.get('fadeIn', 0.0), tr.get('fadeOut', 0.0), tr.get('until'))
        report['tracks'] += 1

    b = job['buses']
    nar = buses['narration']
    act = activity(nar)
    speech = act > .5
    nar_rms = rms(nar[speech]) if speech.any() else 0.0
    nar_gain = undb(b['narration']['targetRmsDb']) / nar_rms if nar_rms > 0 else 1.0
    nar *= nar_gain
    voice_level = b['narration']['targetRmsDb']
    mus = buses['music']
    mus_rms = rms(mus[mus.any(axis=1)]) if mus.any() else 0.0
    mus_gain = undb(voice_level + b['music']['levelDb']) / mus_rms if mus_rms > 0 else 0.0
    mus *= mus_gain
    fx = buses['sfx']
    fx_peak = float(np.abs(fx).max()) if fx.any() else 0.0
    # effects are short: level them by peak, a few dB above the voice RMS target plus the relative level
    fx_gain = undb(voice_level + b['sfx']['levelDb'] + 12) / fx_peak if (fx_peak > 0 and b['sfx']['enabled']) else 0.0
    fx *= fx_gain
    bed = buses['bed']
    has_bed = 'bed' in b
    bed_rms = rms(bed[bed.any(axis=1)]) if bed.any() else 0.0
    bed_gain = undb(voice_level + b['bed']['levelDb']) / bed_rms if (has_bed and bed_rms > 0) else 0.0
    bed *= bed_gain

    d = job['ducking']
    duck_curve = np.ones(n)
    undocked_speech_rms = rms(mus[speech]) if speech.any() and mus.any() else 0.0
    if d['enabled'] and mus.any() and speech.any():
        follower = smooth(act, d['attack'], d['release'])
        duck_curve = 1 - (1 - undb(d['amountDb'])) * follower
        mus *= duck_curve[:, None]
    # measured depth: the same music signal under speech, after vs before ducking (independent of the music's own dynamics)
    duck_measured = db(rms(mus[speech])) - db(undocked_speech_rms) if undocked_speech_rms > 0 else None
    # for information: music level under speech vs where nobody speaks (includes fades and the music's own changes)
    quiet = (~speech) & mus.any(axis=1)
    contrast = db(rms(mus[speech])) - db(rms(mus[quiet])) if speech.any() and quiet.any() and mus.any() else None

    pre = nar + mus + fx + bed
    nan = int(np.isnan(pre).sum())
    pre = np.nan_to_num(pre)
    peak = float(np.abs(pre).max()) if pre.size else 0.0
    headroom = 1.0
    if peak > undb(-1.0):
        headroom = undb(-1.0) / peak
        pre *= headroom
        nar *= headroom
        mus *= headroom
        fx *= headroom
        bed *= headroom
    stems = job['out']['stems']
    write(stems['narration'], nar)
    write(stems['music'], mus)
    write(stems['sfx'], fx)
    if has_bed and 'bed' in stems:
        write(stems['bed'], bed)
    write(job['out']['premix'], pre)

    def level(x):
        nz = x[x.any(axis=1)] if x.any() else x
        return {'rmsDb': round(db(rms(nz)), 2) if nz.size else None, 'peakDb': round(db(float(np.abs(x).max())), 2) if x.any() else None}

    report.update({
        'op': 'mix',
        'frames': n,
        'gains': {'narration': round(db(nar_gain), 2), 'music': round(db(mus_gain), 2) if mus_gain else None, 'sfx': round(db(fx_gain), 2) if fx_gain else None, 'headroomDb': round(db(headroom), 2)},
        'levels': {'narration': level(nar), 'music': level(mus), 'sfx': level(fx), 'premix': level(pre)},
        'speechSeconds': round(float(speech.sum()) / SR, 3),
        'ducking': {'enabled': bool(d['enabled']), 'targetDb': d['amountDb'], 'measuredDb': round(duck_measured, 2) if duck_measured is not None else None,
                    'speechVsQuietDb': round(contrast, 2) if contrast is not None else None,
                    'minGainDb': round(db(float(duck_curve.min())), 2), 'attack': d['attack'], 'release': d['release']},
        'nanSamples': nan,
        'prePeakDb': round(db(peak), 2) if peak > 0 else None,
    })
    if has_bed:
        report['gains']['bed'] = round(db(bed_gain), 2) if bed_gain else None
        report['levels']['bed'] = level(bed)
    return report
