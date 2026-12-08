# Technical decisions

Architecture decision records for Reel Engine. Each entry: context, decision, consequences. Newest last.

## ADR-001 · Approved scope adjustments (v0.1)
- **Context:** ARCHITECTURE.md v0.1 was approved with adjustments.
- **Decision:** name `reel-engine`, folder next to `lemo-opuscar/`; first template family *neutral explainer*; default voice **Kokoro**, **edge-tts** as alternative provider; reference project `historia-ia`; development on **Windows**, production on a **CPU-only Linux VPS**. Templates are owned by Reel Engine (no dependency on Lemo's internal styles). A renderer abstraction allows replacing Lemo later. `prepare` and `run` are fully separate; `run` never calls an LLM. Stage cache by content hash. Canvas 2D first (CPU). Asset management with provenance, licence and hash. No frontend, PostgreSQL or Redis for now.
- **Consequences:** phases 1+ must keep LLM-free code paths for `run`; template contracts may not import from `$LIB/styles/`.

## ADR-002 · Lemo-Opuscar is an external, read-only dependency
- **Decision:** the engine references the library by path (`lemo.path`, `REEL_LIB`) and calls its tools as processes. It never writes inside it. `reel doctor` reports tracked-file modifications (`lemo-pristine`) and the commit, compared with the pin `lemo.expectedCommit` (`439b98a`).
- **Why:** the library updates independently; a pin plus adapter contract tests (phase 2) make upgrades deliberate.
- **Consequence:** a commit mismatch is a warning, not a failure, so a newer library can still be inspected.

## ADR-003 · Commit detection reads `.git` files, not the git binary
- **Decision:** `readGitCommit()` parses `.git/HEAD`, loose refs, `packed-refs`, detached HEADs and `.git` files of worktrees.
- **Why:** a production VPS may not have git; reading files is fast and has no ownership checks (git refuses repos owned by another user — "dubious ownership" — which happens between WSL and Windows).
- **Consequence:** the pristine check (which needs `git status`) is skipped without git.

## ADR-004 · Node.js ≥ 22, TypeScript compiled with `tsc`, ESM, no runtime dependencies
- **Decision:** `engines.node >=22`; TypeScript 5 strict, `module: NodeNext`, compiled to `dist/` with `tsc`. Runtime has zero npm dependencies in phase 0; dev dependencies are `typescript` and `@types/node`.
- **Why:** compiled JS runs identically on Windows and Linux with no loader flags; Node 22 is the LTS the architecture targets (Windows dev machine currently has Node 24, which satisfies the range). Fewer dependencies = smaller supply-chain surface and simpler VPS images.
- **Alternatives rejected:** `tsx`/ts-node (extra runtime dependency), Node's native type stripping (not enabled by default on every 22.x and does not type-check).

## ADR-005 · Tests use the built-in `node:test` runner
- **Decision:** `npm test` = `tsc` + `node --test "dist/tests/**/*.test.js"`. Child processes in tests are `process.execPath -e <script>` so they behave the same on Windows and Linux.
- **Why:** no test framework dependency; the runner ships with Node 22.

## ADR-006 · Process runner contract
- **Decision:** `runProcess(cmd, args, opts)` is the only way to start tools.
  - No shell ever (`shell: false`); arguments are an array and reach the program literally.
  - Executables resolved by `which()` (PATH + PATHEXT on Windows); missing ones return `spawnError.code = "ENOENT"`.
  - `.cmd`/`.bat` refused on Windows (`EUNSAFE`): they run only through `cmd.exe`, which re-parses arguments (the class of bug behind CVE-2024-27980). Call the real executable (e.g. `node.exe`, `ffmpeg.exe`) instead.
  - Timeouts and `AbortSignal` kill the **whole process tree** — `taskkill /T /F` on Windows, process-group `SIGTERM` then `SIGKILL` on POSIX (children start `detached` there) — because Lemo's tools start Chromium and ffmpeg as grandchildren.
  - Output is captured with a per-stream byte cap keeping the **tail** (errors are at the end), with `stdoutTruncated`/`stderrTruncated` flags; optional `onLine` streaming for progress.
  - It never throws for tool failure; `runChecked()` converts failure into an `EngineError` (`PROCESS_SPAWN_FAILED`, `PROCESS_TIMEOUT`, `PROCESS_FAILED`) with the last stderr lines.
- **Why:** structured, testable results for the orchestrator and for agents consuming `--json`; no injection risk from user-provided text (narration, titles) passed as arguments.

## ADR-007 · Configuration layering
- **Decision:** `engine.config.json` (committed defaults) ← `engine.local.json` (git-ignored, per machine) ← `REEL_*` environment variables (`REEL_LIB`, `REEL_FFMPEG`, `REEL_FFPROBE`, `REEL_PYTHON`, `REEL_LEMO_PYTHON`, `REEL_NODE`). `REEL_CONFIG` or `--config` selects the file; otherwise it is searched upwards from the working directory. Relative paths resolve against the config file's folder. Invalid values fail fast with `CONFIG_INVALID` (exit 2).
- **Why:** the same repository runs on the Windows dev machine and the Linux VPS with only machine-local overrides.

## ADR-008 · `reel doctor` checks and severities
- **Decision:** checks — `node` (≥22), `ffmpeg`/`ffprobe` (≥7, same as Lemo's `mux.sh`), `python` (system interpreter in `>=3.11 <3.14`, the range kokoro-onnx supports), `lemo` (markers, version, commit vs pin), `lemo-pristine`, `lemo-venv` (native to this OS, core/voice/music modules importable), `chromium` (headless-shell revision expected by Lemo's `playwright-core`, plus `ldd` missing-library check on Linux), `model-kokoro`, `model-whisper` (Hugging Face cache), `disk`.
  - `fail` = `run` cannot work (missing tool, wrong version, missing library/venv/browser, missing Kokoro model while Kokoro is the default voice).
  - `warn` = degraded or needs network later (Whisper model not cached, commit differs from pin, voice tier incomplete, Python only outside the range).
  - Exit 0 when there is no `fail` (warnings allowed), 1 otherwise, 2 for usage/config errors. `--json` prints one JSON document on stdout.
- **Why:** agents and CI read a single machine-readable verdict; humans get hints with the exact command to fix each item.

## ADR-009 · Per-OS Python venv for Lemo
- **Context:** the library's `.venv` was created from WSL (Linux). A venv is tied to one OS/interpreter; Windows cannot run `.venv/bin/python`.
- **Decision:** `reel doctor` classifies the venv as `native`, `foreign` or `missing`. A foreign venv fails on that OS with a hint. `lemo.python` / `REEL_LEMO_PYTHON` can point to an interpreter **outside** the library, so a Windows venv can coexist without touching the library.
- **Open question for phase 1:** whether the Windows dev venv lives in `reel-engine/.venv-lemo/` (engine-owned) or inside the library via its own `setup.sh` (which would add files to the library folder).
