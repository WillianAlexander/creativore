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

## ADR-010 · Per-OS Lemo venvs inside reel-engine (resolves ADR-009's open question)
- **Decision (approved):** the Python environment that runs Lemo's audio/voice tools lives in reel-engine, one per OS: `.venv-lemo-win/` (Windows) and `.venv-lemo-linux/` (Linux/VPS), both git-ignored. Nothing is created or added inside `lemo-opuscar/`. Venvs are never copied between operating systems.
- **Configuration:** paths are explicit, set per machine in `engine.local.json` (`{"lemo": {"python": ".venv-lemo-win/Scripts/python.exe"}}` on Windows, `.venv-lemo-linux/bin/python` on Linux) or `REEL_LEMO_PYTHON`. No auto-discovery, so a machine never silently picks the other OS's venv.
- **Status:** creating the venvs is an installation step, not part of phase 1.

## ADR-011 · Contracts are versioned by a `contract` field: `reel.<kind>/v<major>`
- **Decision:** every document declares `"contract": "reel.project/v1"`, `"reel.scenes/v1"` or `"reel.template/v1"`. The engine checks it before schema validation and reports `CONTRACT_MISSING`, `CONTRACT_INVALID`, `CONTRACT_KIND_MISMATCH` or `CONTRACT_UNSUPPORTED` (newer major → "upgrade reel-engine"; older major without migration → "no migration").
- **Evolution policy:** adding an optional field = same major. Removing/renaming a field, changing a meaning or tightening a rule = new major, a new `schemas/v<N>/` folder, and a migration `v<N-1> → v<N>` registered in `MIGRATIONS` (`src/contracts/registry.ts`). The engine reads every major listed in `CONTRACTS[kind].supported`. No migrations exist yet: v1 is the first contract.
- **Why a field and not `$schema`:** `$schema` is an editor hint (a path or URL that differs per machine); `contract` is a stable, short identifier the engine owns. `$schema` stays allowed for editor autocompletion.

## ADR-012 · JSON Schema draft 2020-12 with AJV in strict mode
- **Decision:** schemas in `schemas/v1/` (`common`, `project`, `scenes`, `template`), loaded at runtime by one AJV 2020 instance (`ajv@8.x`, `ajv-formats@3.x`, exact versions pinned in package.json). Strict mode is on (unknown keywords and ignored defaults are schema bugs), except `strictRequired`, which rejects legitimate `if/then: {required}` blocks. `allErrors` is on so an agent gets every problem in one pass. `useDefaults` is off: validation never changes the document.
- **Template params:** each template's `params` is itself a JSON Schema, compiled on demand by a second AJV instance that knows the common definitions (`resolvedAsset`), so a template can accept assets without knowing project paths. A params schema may not declare `$id`.

## ADR-013 · Validation is two-layered: shape (schema) then references (code)
- **Decision:** schema errors stop cross-reference checks for that document (references would be noise on a malformed file). Cross-reference checks (`src/contracts/validate.ts`) cover: sections/lines unique and ordered; silent sections need `duration`; voice `file` provider needs audio assets; scenes belong to the project; scene ids unique; template exists, is valid, satisfies the version requirement and the theme; anchors exist, belong to the scene's section, are ordered; scenes tile each section exactly; every section has scenes; scenes are grouped and in section order; cues inside their scene and known to the template; bindings resolve; asset references resolve; resolved params pass the template's params schema.
- **Issue format:** every problem is `{severity, code, message, file, pointer}` with a JSON Pointer, the same for schema and reference errors. Codes are stable (tests assert them), messages are for humans/agents.
- **Template manifest errors** are reported only for templates the project uses (an unrelated broken template does not block a project), plus registry-level errors (duplicates, missing folder).
- **Validation is read-only** (a test proves the project folder is byte-identical afterwards) and makes no network or LLM calls.

## ADR-014 · Time anchors are symbolic in phase 1
- **Decision:** anchors (`@section.start|end`, `<line>`, `<line>>`, `±offset`) are checked by reference and order only; offsets break ties only between anchors on the same point, because line durations exist only after the voice is synthesised (phase 3). Tiling compares canonical anchors (`"s1+0"` = `"s1"`), so scenes cannot leave gaps or overlap symbolically.
- **Consequence:** an offset large enough to invert two different anchors (`"a+30"` before `"b"`) is detected in phase 3 when the timeline is built.

## ADR-015 · Bindings and asset references are explicit objects
- **Decision:** a parameter is bound with `{"$bind": "content.a.b[0]"}` (dot and index path, rooted at `project.content`) and refers to an asset with `{"$asset": "<id>"}`, which resolves to `{asset, type, path}`. No string interpolation (`"{{…}}"`): explicit objects are unambiguous, schema-checkable and need no escaping. Lookups use own properties only (`"toString"` is not content).
- **Errors:** `BIND_INVALID`, `BIND_UNRESOLVED` (with the first missing segment), `ASSET_UNKNOWN` (not declared) vs `ASSET_UNUSABLE` (declared but missing/hash mismatch).

## ADR-016 · Asset management: provenance, licence and hash are mandatory
- **Decision:** each asset (in `project.json` or a template's `assets`) declares `id`, `type`, relative `path`, `sha256`, `license` and `source` (provenance). Checks: path stays inside its base folder (schema pattern + realpath containment, so `..`, absolute paths, drive letters, backslashes and escaping symlinks are rejected), file exists and is a regular file, sha256 matches the bytes, ids unique, `derived` sources name declared assets.
- **Licence policy:** permissive list (CC0, CC-BY 3.0/4.0, OFL, MIT, Apache-2.0, BSD, ISC, Unlicense, `LicenseRef-Own|Generated|PublicDomain`) accepted; licences with extra terms (CC-BY-SA/NC/ND, ODbL, GPL family, `LicenseRef-Proprietary`) need `"acceptedTerms": true`; CC-BY and ODbL need `attribution`; anything else is a warning (`LICENSE_UNKNOWN`). Provenance: `download` needs `url` + `retrievedAt`, `generated` needs `tool`, `derived` needs `from`.
- **Why:** reproducible runs (the hash pins exact bytes for the stage cache in later phases) and a CREDITS file that can be generated, not remembered.
- **Repository:** `.gitattributes` keeps fixture assets byte-exact (`binary`) and text files LF, so hashes match on Windows checkouts.

## ADR-017 · Canvas 2D first is enforced as a warning
- **Decision:** templates declare `kind` (`canvas2d`, `webgl`, `three`). With `render.preferCanvas2d` (default true), using a non-canvas2d template produces `TEMPLATE_NOT_CPU` (warning): the project stays valid, the cost is visible.

## ADR-018 · `reel validate`
- **Decision:** `reel validate <project-dir|project-id> [--json] [--templates <dir>] [--config <file>]`. A bare id resolves to `<paths.projects>/<id>`. Exit 0 valid (warnings allowed), 1 invalid, 2 usage/config error. `--json` prints the `ValidationReport`. Unknown theme ids are a warning until the theme contract exists (phase 2).
