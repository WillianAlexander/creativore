"""WAV in/out at 48 kHz. Internal signals are float64 arrays shaped (frames, 2)."""
import numpy as np
import soundfile as sf
import soxr

from . import SR


def read(path, sr=SR):
    """Reads any WAV/FLAC as stereo float64 at `sr` (resampled with soxr HQ when needed)."""
    x, fs = sf.read(path, dtype='float64', always_2d=True)
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    elif x.shape[1] > 2:
        x = x[:, :2]
    if fs != sr:
        x = soxr.resample(x, fs, sr, quality='HQ')
    return np.ascontiguousarray(x)


def write(path, x, sr=SR):
    """Writes PCM 24-bit. Values are clipped to [-1, 1) only at the conversion (callers keep headroom)."""
    sf.write(path, np.clip(x, -1.0, 1.0 - 2 ** -23), sr, subtype='PCM_24')


def db(x):
    return 20 * np.log10(np.maximum(x, 1e-12))


def undb(d):
    return 10 ** (d / 20)


def rms(x):
    return float(np.sqrt(np.mean(np.square(x)))) if x.size else 0.0
