# Reel Engine

Local audiovisual production engine: JSON projects + reusable templates, rendered with [Lemo-Opuscar](https://github.com/lemomo-ai/lemo-opuscar) as an external production library. Design: [ARCHITECTURE.md](ARCHITECTURE.md). Decisions: [docs/DECISIONS.md](docs/DECISIONS.md).

**Status: phase 0 (bootstrap).** Only `reel doctor` exists.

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

## Layout (phase 0)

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
  tests/                        node:test suites (runner, config, lemo detection, version, CLI)
```
