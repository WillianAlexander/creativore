"""Reel Engine audio worker. Usage: python run.py <job.json> <result.json>

One JSON job in, one JSON result out. Operations (job["op"]):
  sfx     render effect recipes to WAV        music   render a music bed to WAV
  mix     mix tracks into stems + premix      analyze measure a WAV (peaks, clipping, NaN, DC, silences)
  transcribe  words and their times in a recording (faster-whisper)
Deterministic: same job → same bytes. Runs with the engine's Lemo venv (numpy, scipy, soundfile, soxr) and imports
Lemo-Opuscar's core/audio/sfx.py read-only (job["lib"]).
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__, file=sys.stderr)
        return 2
    with open(sys.argv[1], encoding='utf-8') as f:
        job = json.load(f)
    lib = job.get('lib')
    if lib:
        sys.path.insert(0, os.path.join(lib, 'core', 'audio'))
    from reel_audio import analyze, mixer, music, sfx_engine
    from reel_audio import transcribe
    ops = {'sfx': sfx_engine.run, 'music': music.run, 'mix': mixer.run, 'analyze': analyze.run, 'transcribe': transcribe.run}
    op = ops.get(job.get('op'))
    if op is None:
        print(f'unknown op {job.get("op")!r}', file=sys.stderr)
        return 2
    result = op(job)
    with open(sys.argv[2], 'w', encoding='utf-8') as f:
        json.dump(result, f, indent=1)
    return 0


if __name__ == '__main__':
    sys.exit(main())
