"""Transcription of a whole recording with word times (faster-whisper), for subtitling a clip whose speech is
already there. The narration check (Lemo's asr_check.py) compares known lines one by one; this has no script to
compare against and returns what it hears.

Job: {"op": "transcribe", "audio": wav, "language": "es", "model": "small"}
Result: {"words": [[word, t0, t1], ...], "text": str, "language": str, "model": str}
"""
import soundfile as sf
import soxr


def run(job):
    from faster_whisper import WhisperModel

    y, sr = sf.read(job['audio'], dtype='float32', always_2d=True)
    y = y.mean(axis=1)
    if sr != 16000:
        y = soxr.resample(y, sr, 16000)
    model = WhisperModel(job.get('model', 'small'), device='cpu', compute_type='int8')
    segments, info = model.transcribe(y, beam_size=5, language=job.get('language') or None, word_timestamps=True,
                                      vad_filter=True, condition_on_previous_text=False)
    words = []
    for seg in segments:
        for w in seg.words or []:
            text = w.word.strip()
            if text:
                words.append([text, round(float(w.start), 3), round(float(w.end), 3)])
    return {'op': 'transcribe', 'words': words, 'text': ' '.join(w[0] for w in words), 'language': info.language,
            'model': job.get('model', 'small')}
