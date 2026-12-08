"""Analysis for QC: sample peak, clipped runs, NaN/Inf, DC offset, silences (with positions), duration, format."""
import numpy as np
import soundfile as sf

from .io import db


def silences(x, sr, threshold_db, min_len, win=.05):
    w = int(win * sr)
    if w <= 0 or len(x) < w:
        return []
    mono = np.abs(x).max(axis=1)
    k = len(mono) // w
    frames = mono[:k * w].reshape(k, w)
    rms_db = 20 * np.log10(np.maximum(np.sqrt(np.mean(frames ** 2, axis=1)), 1e-12))
    quiet = rms_db < threshold_db
    out, start = [], None
    for i, q in enumerate(list(quiet) + [False]):
        if q and start is None:
            start = i
        elif not q and start is not None:
            if (i - start) * win >= min_len:
                out.append([round(start * win, 3), round(i * win, 3)])
            start = None
    return out


def clipped_runs(x, level=.999, run=3):
    """Count of places where ≥ `run` consecutive samples sit at full scale (digital clipping)."""
    hits = 0
    for ch in range(x.shape[1]):
        a = np.abs(x[:, ch]) >= level
        if not a.any():
            continue
        edges = np.diff(np.concatenate([[0], a.astype(np.int8), [0]]))
        starts, ends = np.where(edges == 1)[0], np.where(edges == -1)[0]
        hits += int(np.sum((ends - starts) >= run))
    return hits


def run(job):
    if 'files' in job:
        base = {k: v for k, v in job.items() if k != 'files'}
        return {'op': 'analyze', 'results': [run({**base, 'file': f}) for f in job['files']]}
    info = sf.info(job['file'])
    x, sr = sf.read(job['file'], dtype='float64', always_2d=True)
    bad = ~np.isfinite(x)
    nonfinite = int(bad.sum())
    x = np.where(bad, 0, x)
    peak = float(np.abs(x).max()) if x.size else 0.0
    return {
        'op': 'analyze',
        'file': job['file'],
        'sampleRate': int(sr),
        'channels': int(x.shape[1]),
        'subtype': info.subtype,
        'frames': int(len(x)),
        'duration': round(len(x) / sr, 6),
        'peakDb': round(db(peak), 3) if peak > 0 else None,
        'clippedRuns': clipped_runs(x),
        'fullScaleSamples': int(np.sum(np.abs(x) >= .999)),
        'nonFinite': nonfinite,
        'dcOffset': round(float(np.abs(x.mean(axis=0)).max()), 6) if x.size else 0.0,
        'silences': silences(x, sr, float(job.get('silenceDb', -60)), float(job.get('minSilence', 1.5))),
    }
