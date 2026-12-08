# Reel Engine

Local audiovisual production engine: JSON projects + reusable templates, rendered with [Lemo-Opuscar](https://github.com/lemomo-ai/lemo-opuscar) as an external production library. Design: [ARCHITECTURE.md](ARCHITECTURE.md). Decisions: [docs/DECISIONS.md](docs/DECISIONS.md).

**Status: phase 2 (runtime, templates, scene resolution).** Commands: `reel doctor`, `reel validate`, `reel templates`, `reel stage`, `reel preview`. No MP4 or audio yet.

## Requirements

| Tool | Version | Notes |
|---|---|---|
| Node.js | ≥ 22 | engine runtime |
| FFmpeg + ffprobe | ≥ 7 | Lemo's `mux.sh` refuses older versions |
| Python | 3.11–3.13 | for Lemo's venv (kokoro-onnx does not support 3.14 yet) |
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

## Lemo Python environments (one per OS)

Lemo's Python tools run from a venv inside reel-engine, never inside `lemo-opuscar/`: `.venv-lemo-win/` on Windows, `.venv-lemo-linux/` on Linux (both git-ignored, never copied between systems). Point the engine at it in `engine.local.json`:
```json
{ "lemo": { "python": ".venv-lemo-win/Scripts/python.exe" } }
```
(`.venv-lemo-linux/bin/python` on Linux) or with `REEL_LEMO_PYTHON`.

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

## Run a project (phase 2)

```powershell
node dist/src/cli/reel.js templates                              # registered templates
node dist/src/cli/reel.js validate demo-neutral                  # contracts + references
node dist/src/cli/reel.js stage demo-neutral                     # → build/demo-neutral/stage (runnable page)
node dist/src/cli/reel.js preview demo-neutral --at 1,10,24      # stills + events + reading check via Lemo
```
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
  src/contracts/                registry/versioning, types, validation, anchors, bindings, assets, templates
  tests/                        node:test suites + fixtures/ (templates, projects)
```
