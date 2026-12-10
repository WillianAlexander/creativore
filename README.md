# Reel Engine

Local audiovisual production engine: JSON projects + reusable templates, rendered with [Lemo-Opuscar](https://github.com/lemomo-ai/lemo-opuscar) as an external production library. Design: [ARCHITECTURE.md](ARCHITECTURE.md). Decisions: [docs/DECISIONS.md](docs/DECISIONS.md).

**Status: phase 5 (orchestrator, stage cache, MP4).** First complete, reproducible flow: project manifests → verified MP4.

## Requirements

| Tool | Version | Notes |
|---|---|---|
| Node.js | ≥ 22 | engine runtime |
| FFmpeg + ffprobe | ≥ 7 | Lemo's `mux.sh` refuses older versions |
| Python | 3.12 (pinned) | for the Lemo venvs on Windows, Linux and the VPS |
| Lemo-Opuscar | pinned commit `439b98a` | cloned next to this folder (`../lemo-opuscar`), never modified |
| Chromium headless shell | revision expected by Lemo's `playwright-core` | installed by Lemo's `setup.sh deps` |

## Install

Windows (PowerShell):
```powershell
cd D:\Willian\Video\reel-engine
npm install
npm run build
node dist/src/cli/reel.js doctor            # human report
node dist/src/cli/reel.js doctor --json     # machine-readable report
npm test
```

Linux / WSL / VPS:
```sh
cd reel-engine
npm install && npm run build
node dist/src/cli/reel.js doctor --json
npm test
```

Machine-specific paths go in `engine.local.json` (git-ignored), for example:
```json
{ "tools": { "ffmpeg": "C:/ffmpeg/bin/ffmpeg.exe", "ffprobe": "C:/ffmpeg/bin/ffprobe.exe" } }
```
or environment variables: `REEL_LIB`, `REEL_FFMPEG`, `REEL_FFPROBE`, `REEL_PYTHON`, `REEL_LEMO_PYTHON`, `REEL_NODE`, `REEL_CONFIG`.

## `reel doctor`

Exit codes: `0` ready (warnings allowed) · `1` at least one check failed · `2` usage or configuration error.

Checks: `node`, `ffmpeg`, `ffprobe`, `python`, `lemo` (location, version, commit vs pin), `lemo-pristine` (no tracked file modified), `lemo-venv`, `chromium`, `model-kokoro`, `model-whisper`, `disk`. Each has `status` (`ok`/`warn`/`fail`/`skip`), `detail`, and when relevant `path`, `version`, `hint`.

`reel audio` writes `build/<id>/audio/`: `audio-timeline.json`, `stems/{narration,music,sfx}.wav`, `premix.wav`, `master.wav` (48 kHz PCM 24), `<id>.m4a` (AAC 192k) and `report.json` (inputs with hashes, levels, measured ducking, mastering passes, QC). It needs a current voice timeline (`reel voice`), never renders video, and is cached by the hash of every input and parameter (`--force` rebuilds). Targets: `output.loudness` (−14 LUFS) and `output.truePeak` (−1 dBTP) per project.

## Lemo Python environments (one per OS)

Lemo's Python tools run from a venv inside reel-engine, never inside `lemo-opuscar/`: `.venv-lemo-win/` on Windows, `.venv-lemo-linux/` on Linux (both git-ignored, never copied between systems). Python is pinned to **3.12** everywhere. On Windows, the official `python` NuGet package unpacked into `.tools/win/python312/` avoids any system install:
```powershell
# once: download https://api.nuget.org/v3-flatcontainer/python/3.12.10/python.3.12.10.nupkg, unzip its tools/ folder to .tools\win\python312
.tools\win\python312\python.exe -m venv .venv-lemo-win
.venv-lemo-win\Scripts\python.exe -m pip install -r ..\lemo-opuscar\requirements.txt -r ..\lemo-opuscar\requirements-voice.txt
```
```sh
python3.12 -m venv .venv-lemo-linux && .venv-lemo-linux/bin/python -m pip install -r ../lemo-opuscar/requirements.txt -r ../lemo-opuscar/requirements-voice.txt
```
Point the engine at them in `engine.local.json`, with one section per OS so Windows and WSL can share the folder:
```json
{
  "win32": { "lemo": { "python": ".venv-lemo-win/Scripts/python.exe" }, "tools": { "python": ".tools/win/python312/python.exe", "ffmpeg": ".tools/win/ffmpeg/bin/ffmpeg.exe", "ffprobe": ".tools/win/ffmpeg/bin/ffprobe.exe" } },
  "linux": { "lemo": { "python": ".venv-lemo-linux/bin/python" }, "tools": { "python": "python3.12" } }
}
```
or with `REEL_LEMO_PYTHON` / `REEL_FFMPEG`. Edge TTS decodes MP3 with ffmpeg, so Windows needs one (a portable build in `.tools/`, git-ignored, works).

## Contracts (v1)

| File | Contract | Schema |
|---|---|---|
| `projects/<id>/project.json` | `reel.project/v1` — what to make: output, voice, music, timing, sections, narration, content, assets | `schemas/v1/project.schema.json` |
| `projects/<id>/scenes.json` | `reel.scenes/v1` — how it looks: scenes → template + params (`$bind`, `$asset`) placed with narration anchors | `schemas/v1/scenes.schema.json` |
| `templates/<id>/template.json` | `reel.template/v1` — reusable scene type: kind, entry, themes, params schema, duration, emits, cues, assets, licence | `schemas/v1/template.schema.json` |

Shared definitions (ids, anchors, assets with provenance/licence/sha256) are in `schemas/v1/common.schema.json`. Versioning and evolution rules: `docs/DECISIONS.md` ADR-011.

```powershell
node dist/src/cli/reel.js validate projects/<id>              # human report
node dist/src/cli/reel.js validate projects/<id> --json       # ValidationReport JSON
node dist/src/cli/reel.js validate tests/fixtures/projects/explainer-demo --templates tests/fixtures/templates
```
Exit codes: `0` valid (warnings allowed) · `1` invalid · `2` usage/config error.

## Produce a video

```powershell
node dist/src/cli/reel.js produce demo-neutral        # prepare + run → out/demo-neutral/demo-neutral.mp4 (+ SRT, poster, qc.json, production.json)
node dist/src/cli/reel.js status demo-neutral         # each stage: status, up to date or why it must run
node dist/src/cli/reel.js report demo-neutral         # production report; complete only after the final QC passes
```

| Command | What it does |
|---|---|
| `reel prepare <p> [--force [stage,…]]` | `validate → voice → stage`; writes `build/<id>/production/prepare.lock.json` |
| `reel run <p> [--stage <id>] [--force [stage,…]]` | `render`, `audio` (independent), `mux`, `qc`, `finalize`; resumes from the first stage that is not up to date; refuses (`PREPARE_STALE`) if prepared data changed; never re-runs prepare stages |
| `reel produce <p> [--force [stage,…]]` | prepare + run |
| `reel status <p>` / `reel report <p>` | state per stage (`pending/running/completed/failed/skipped`), reasons, times; final report |
| `reel qc <p>` | final audiovisual QC of the current MP4 |

Each stage is reused when its identity (inputs, config, stage version, tool versions, dependency output hashes) and its output hashes still match: changing only the music rebuilds audio, mux and QC but not the render; changing a scene's text re-renders but reuses the audio; moving a cue rebuilds both. Delivery: H.264 CRF 18 yuv420p BT.709 (or `output.video: "copy"`), the mastered AAC copied bit-exact, selectable `mov_text` subtitles plus the `.srt`. State and records: `build/<id>/production/` (`state.json`, `report.json`).

## Local Render Agent (phase 7.1)

`reel-agent` is a separate local CLI for hardware/Blender diagnostics and declarative job-manifest validation. It does not render jobs in phase 7.1; rendering and job execution are not implemented yet.

```powershell
node dist/src/agent/cli.js doctor --verify
node dist/src/agent/cli.js capabilities
node dist/src/agent/cli.js job validate tests/fixtures/agent/job.json
```

```sh
node dist/src/agent/cli.js doctor --verify
node dist/src/agent/cli.js capabilities --json
node dist/src/agent/cli.js job validate tests/fixtures/agent/job.json --json
```

`doctor --verify` verifies Blender backends and saves `<home>/capabilities.json`; `doctor` without verification reuses a fresh cached result, or exits 0 when Blender is okay while noting that rendering capability is not verified. `capabilities` reports the saved report's freshness. `job validate` only validates a job manifest (PNG sequences only) and never writes files. Home defaults to `%LOCALAPPDATA%\\ReelEngine\\Agent` on Windows and `$XDG_DATA_HOME/reel-engine/agent` (fallback `~/.local/share/reel-engine/agent`) on Linux; `REEL_AGENT_HOME` overrides these defaults. Relative configured homes resolve from the repository root. Exit codes: `0` usable/valid, `1` failed diagnosis, missing report, or invalid job, `2` usage/configuration error. A failed GPU backend does not fail the global diagnosis when CPU is verified.

### Phase 7.2: local job coordination

Phase 7.2 stores validated jobs and coordinates their state; **jobs are not executed or rendered yet**. Use the following commands:

```sh
node dist/src/agent/cli.js job submit tests/fixtures/agent/job.json --request-id local-demo
node dist/src/agent/cli.js job list --state ready
node dist/src/agent/cli.js job status orbit-test --events
node dist/src/agent/cli.js job cancel orbit-test --json
node dist/src/agent/cli.js coordinator status --json
node dist/src/agent/cli.js coordinator recover --dry-run --json
node dist/src/agent/cli.js coordinator recover --json
```

Jobs move through `queued`, `validating`, then `ready` or `failed`; cancellation uses `cancelling` when validation is in progress, otherwise `cancelled`. Exit code `3` means a coordinator or job lock is busy; retry after the other process finishes. Read-only listing, status, and dry-run recovery do not create the agent home.

### Phase 7.3: local Blender execution

7.3 runs one job per invocation (`--once` is accepted as the sole mode). Only Cycles CPU jobs using `reference-orbit@1` run; GPU and Eevee jobs are refused and remain `ready`. Blender logs are retained in `<home>/jobs/<id>/logs/`; successful PNG results are published to `<home>/jobs/<id>/artifacts/result/`. Successful runs remove `work/`; interrupted runs remain interrupted until explicitly resumed. `coordinator recover` marks interrupted work for later explicit resume and on Linux kills a surviving Blender only when its process identity is verified. Windows process-tree behavior is limited: in the real 7.3 tests Blender ended with the executor in every test; this is observed behavior, not a guarantee for every orphaned process tree.

Windows (PowerShell):
```powershell
node dist/src/agent/cli.js job run --once orbit-test --json
node dist/src/agent/cli.js job resume orbit-test --json
node dist/src/agent/cli.js artifacts verify orbit-test --json
```

Linux:
```sh
node dist/src/agent/cli.js job run --once orbit-test --json
node dist/src/agent/cli.js job resume orbit-test --json
node dist/src/agent/cli.js artifacts verify orbit-test --json
```

Without an id, `job run` executes the first ready job; no ready job is an `idle` success. `job resume` is explicit and reports compatible identity, reusable frames and publication status; it never declares interrupted work successful by itself. `job status` includes progress while `progress.json` exists, then the published result summary and attempt record after success. `coordinator recover` safely cleans up interrupted executions; run `job resume <id>` before running one again. Exit codes: `0` succeeded/idle, `1` failed/cancelled/not-runnable/integrity, `2` usage/configuration, `3` lease or lock held, `130` interrupted by Ctrl-C/SIGTERM.

### Import a published render as an image-sequence project

`media.sequence` preloads every declared PNG before the player signals `READY`; `fps` holds the final frame, `stretch` maps the sequence over the narration scene, and `loop` repeats it. The standalone bridge checks the succeeded job, publication and hashes, then validates and atomically publishes a new project without overwriting an existing one.

Windows (PowerShell; build first):
```powershell
node dist/src/bridge/cli.js import --job orbit-smoke --parent build\e2e\projects --id orbit-smoke-film --title "Orbit smoke" --narration "Esta es una demostración de una secuencia de imágenes tridimensionales." --fit stretch --fps 24 --expect-frames 4 --expect-size 1280x720 --json
node dist/src/cli/reel.js validate build\e2e\projects\orbit-smoke-film
```

Bridge exit codes: `0` imported, `1` rejected job/publication/project, `2` usage. Imported PNGs are copied into the project (not streamed lazily by the template); large sequences therefore require storage and image-decoding memory proportional to the sequence.

## Run the steps one by one

```powershell
node dist/src/cli/reel.js templates                              # registered templates
node dist/src/cli/reel.js validate demo-neutral                  # contracts + references
node dist/src/cli/reel.js voice demo-neutral                     # Kokoro voice + speech check → voice timeline + SRT
node dist/src/cli/reel.js audio demo-neutral                     # narration + music + effects → master.wav + demo-neutral.m4a + QC report
node dist/src/cli/reel.js stage demo-neutral                     # → build/demo-neutral/stage, scenes on the voice timeline
node dist/src/cli/reel.js preview demo-neutral --at 1,10,24      # stills + events + reading check via Lemo
```
`reel voice` writes `build/<id>/voice/` (`current/*.wav`, `voice.json`, `timeline.json`, `asr.json`, `subtitles_<lang>.srt`) and caches audio per line in `build/.cache/voice/`. `--provider edge` uses Edge TTS; `--no-asr` skips the speech check (word times are then marked `approximate`). Human recordings: `"voice": {"provider": "file"}` and one audio asset per line (`"file": "<asset id>"`); silence at the edges is trimmed unless `"trimSilence": false`. `voice.json` records provider, model (with content hashes), voice, language and exact parameters for every line. `reel stage --timing voice` refuses a timeline that no longer matches the narration; the default `auto` falls back to the text estimate with a warning.
The stage folder honours the page contract (`window.READY`, `DUR`, `EV`, `TEXTS(t)`, `render(t)`), so any renderer can open it. Writing templates: [docs/TEMPLATE-API.md](docs/TEMPLATE-API.md). Themes: `themes/<id>/theme.json` (`reel.theme/v1`).

## Layout

```
reel-engine/
  ARCHITECTURE.md  README.md  docs/DECISIONS.md
  engine.config.json            committed defaults (engine.local.json overrides, git-ignored)
  package.json  tsconfig.json
  src/cli/reel.ts               CLI entry
  src/config/config.ts          config loading and layering
  src/process/runner.ts         process runner (no shell, timeouts, tree kill, bounded output)
  src/process/which.ts          executable lookup (PATH/PATHEXT)
  src/lemo/detect.ts            Lemo-Opuscar detection, commit, venv, models
  src/doctor/checks.ts          environment checks
  src/doctor/doctor.ts          report + formatting
  src/shared/                   errors, versions, meta
  schemas/v1/                   JSON Schemas (common, project, scenes, template, theme, timeline, resolved)
  templates/                    engine-owned templates (explainer.title, .bullets, .timeline, .stat)
  themes/neutral/               neutral theme + Inter font (OFL)
  projects/demo-neutral/        reference project for the runtime
  src/templates/                Template Registry (multi-root discovery, lookup by version range)
  src/themes/                   theme loading and checks
  src/timeline/                 provisional timeline estimate (phase 3 adds voice timing)
  src/scenes/                   Scene Resolver → reel.resolved/v1
  src/stage/                    Stager (runnable page folder) and CLI glue
  src/runtime/                  browser player + pure core (template API types)
  src/render/                   Renderer abstraction + Lemo adapter (stills, events, readcheck)
  src/voice/                    Voice providers (Kokoro, Edge, file), cache + manifest, ASR adapter, alignment
  src/timeline/service.ts       Timeline Service: real durations, word times, subtitle cues
  src/audio/                    audio registry, audio timeline, Node event extraction, mastering, QC, pipeline
  audio/                        Python audio worker (reel_audio: sfx via Lemo sfx.py, music, mixer + ducking, analysis)
  projects/neural-net-en/       second reference project (English narration)
  src/contracts/                registry/versioning, types, validation, anchors, bindings, assets, templates
  tests/                        node:test suites + fixtures/ (templates, projects)
```
