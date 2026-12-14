---
name: reel-clips
description: >
  Finishes an existing video with Reel Engine: burnt-in subtitles, background music under the speech and, when asked,
  a narration whose script is written from the client's brief.
  Trigger: When asked to subtitle a video, add music or a voice-over to a clip, write a narration from a prompt or
  brief, or change how `reel clip` behaves.
license: Apache-2.0
metadata:
  author: gentleman-programming
  version: "1.0"
---

## When to Use

- A client hands over a finished video and wants subtitles, music, a voice-over, or any mix of the three.
- The narration has to be written from a brief (a prompt) instead of being supplied line by line.
- Not for building a video from a topic: that is `reel-3d-scenes`.

## Critical Patterns

1. **One folder per clip, one file that describes it.** `clips/<id>/clip.json` names the video, the mode and the
   optional music; every file it names sits in the same folder. Media is git-ignored; `clip.json`, `script.json`
   and `subtitles.srt` are source.
2. **Pick the mode by where the words come from.** `transcribe`: the video already has someone speaking, and that
   speech is subtitled. `narrate`: a new voice reads a script. In `narrate` the video's own sound is removed unless
   `original.keep` is true, which leaves it as a quiet bed.
3. **Review the script before making audio.** `reel clip <id> --script-only` writes `script.json` and stops. Read
   it, edit it freely, then run without the flag. An edited script is kept: it is rewritten only when the brief,
   the language or the clip length changes, or with `--rewrite`.
4. **The clip's length is fixed; the narration is fitted to it.** The writer is given a word budget for the clip.
   If the voice still runs long the run stops with `CLIP_NARRATION_TOO_LONG` and the seconds needed: cut lines in
   `script.json` or raise `voice.speed`. Never stretch or trim the picture to fit the voice.
5. **Correct recognised speech in the SRT, not in code.** `transcribe` writes `clips/<id>/subtitles.srt` once.
   Whisper lowercases names and mishears rare words: fix them there. The file is reused until `--rewrite`.
6. **Credentials stay in the environment.** The script writer reads `ANTHROPIC_API_KEY`; nothing secret goes in
   `clip.json`. Without a key, write `script.json` by hand with `"source": "manual"`.
7. **Frames leave the machine only when asked.** `script.frames` (default 0) sends that many stills of the video
   to the script provider so the narration follows the picture. Ask the client before turning it on.
8. **Report what was checked.** The run verifies length, picture size, streams and loudness. It does not judge
   whether the narration suits the picture or whether the music fits: say so, and look at stills yourself.

## clip.json

```json
{
  "contract": "reel.clip/v1",
  "id": "promo-cafe",
  "video": "entrada.mp4",
  "language": "es-ES",
  "mode": "narrate",
  "theme": "neutral",
  "script": { "prompt": "Presentá el café de especialidad a vecinos del barrio, tono cercano, cerrá con la dirección.", "frames": 0 },
  "voice": { "provider": "edge", "voice": "es-ES-AlvaroNeural" },
  "original": { "keep": true, "level": -20 },
  "music": { "file": "musica.mp3", "level": -14, "duck": -9 },
  "subtitles": { "burnIn": true, "maxRows": 2, "maxCharsPerRow": 42 }
}
```

| Field | Meaning |
| --- | --- |
| `mode` | `narrate` or `transcribe` (see pattern 2) |
| `script.prompt` / `script.promptFile` | the client's brief, inline or in a text file in the clip folder |
| `script.provider`, `script.model` | script writer; default `anthropic` with its own default model |
| `voice` | default Edge TTS with the engine's voice for the language (`es` → `es-ES-AlvaroNeural`) |
| `original.keep`, `original.level` | `narrate` only: keep the video's sound as a bed, dB relative to the voice |
| `music.level`, `music.duck` | dB relative to the speech, and extra reduction while someone speaks |
| `theme` | whose subtitle style and fonts are used |
| `subtitles.burnIn` | `false` copies the picture untouched and only adds the selectable track |

## Commands

```bash
node dist/src/cli/reel.js clip <id> --script-only   # narrate: write script.json and stop, to review it
node dist/src/cli/reel.js clip <id>                 # full run → out/<id>/<id>.mp4, report in build/clips/<id>/report.json
node dist/src/cli/reel.js clip <id> --rewrite       # write the script (or transcribe) again
node --test dist/tests/clip-units.test.js           # unit tests of the module
node node_modules/typescript/bin/tsc -p tsconfig.json   # build (npm run build fails on this Windows machine)
```

`<id>` is a folder under `clips/`; a path to any folder with a `clip.json` works too.

## How it is built

| Step | Code | Reuses |
| --- | --- | --- |
| Contract and file checks | `src/clip/contract.ts`, `schemas/v1/clip.schema.json` | engine schema registry |
| Script from the brief | `src/clip/script.ts`, `src/clip/script-anthropic.ts` | — |
| Voice | `src/clip/pipeline.ts` → `runVoice` | engine voice stage, per-line cache, speech check |
| Transcription | `audio/reel_audio/transcribe.py` | faster-whisper from the Lemo venv |
| Placement and cues | `src/clip/place.ts` | `cutCues` from the timeline service |
| Mix and mastering | `src/clip/audio.ts` | engine mixer (`bed` bus added), `master()` |
| Burn-in and mux | `src/clip/subtitles.ts`, `src/clip/render.ts` | FFmpeg with libass; no browser renderer, so no length limit |

To add a script provider: implement `ScriptProvider` (`name`, `defaultModel`, `write(req)` returning lines) and
register it in `SCRIPT_PROVIDERS` in `src/clip/script.ts`. Nothing else in the engine knows which model wrote the
script.

## Limits worth knowing

- Subtitles are drawn by libass, not by the browser renderer the projects use: same font, colours and position as
  the theme, but each row has its own box instead of one rounded panel.
- Lines are spread evenly over the clip. They are not yet timed to specific moments of the picture.
- Music comes from a file the client supplies and is looped to the clip's length; no music is generated or fetched.
- Voices are Edge TTS or Kokoro. Other voice services are not connected yet.
