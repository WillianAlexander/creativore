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

## ADR-019 · Template API v1 (browser module contract)
- **Decision:** a template module exports `default { api: 1, create(ctx) }`; `create` returns `{ render(g, t), events?(), texts?(t) }`. The context gives resolved params, scene-local cues, frame size and scale, a theme API (scaled styles, fonts, palette, case), asset URLs/images, and deterministic helpers (`seg`, `ease`, `rng`, `measure`, `wrap`, `cue`). Full reference: `docs/TEMPLATE-API.md`.
- **Why:** templates stay small and content-free; the player owns cross-cutting concerns (background, camera, transitions, subtitles, event collection, text box mapping), so every template gets them consistently.
- **Manifest:** optional `"api": 1` added to `reel.template/v1` (additive, existing manifests remain valid). The registry refuses templates whose api the runtime does not implement (`TEMPLATE_API`).

## ADR-020 · Theme contract `reel.theme/v1` and the neutral theme
- **Decision:** themes live in `themes/<id>/theme.json`: palette (5 required keys + free names), fonts (each backed by a font asset with licence and sha256), typography keys (`display`, `heading`, `body`, `caption` required; free extras), layout, subtitle style, motion defaults and an event→foley map for phase 4. Every family used by typography must be shipped (`THEME_FONT_UNDECLARED`): system fonts differ between Windows and Linux and would break pixel reproducibility.
- **Neutral theme:** off-white background, near-black text, one blue accent, Inter (OFL-1.1, variable 100–900, downloaded from google/fonts with URL, date and hash recorded).
- **Validation:** `reel validate` keeps reporting an unknown theme as a warning (v1 compatibility); resolving requires it (`THEME_UNKNOWN` error).

## ADR-021 · Engine-generated contracts: timeline, resolved, stage
- **Decision:** `reel.timeline/v1` (section/line times + subtitle cues, `source: estimate|voice`), `reel.resolved/v1` (what the player runs: absolute scene times, resolved params, stage-relative template/theme/asset paths, subtitles, output) and `stage.json` (`reel.stage/v1`: file list with sha256). The resolver validates its own output against the schema; a failure is an engine bug (`RESOLVED_INVALID`).
- **Phase 2 timeline:** estimated from text length (2.6 words/s + punctuation pauses, `say` used when present). Phase 3 supplies measured voice timelines through the same `ResolveOptions.timeline` input; nothing else changes.
- **Times only known after resolution** are checked there: `SCENE_EMPTY`, `SCENE_OVERLAP`, `SCENE_GAP_TIME`, template duration hints (`SCENE_TOO_SHORT/LONG`, `SCENE_FIXED_DURATION`, warnings). This closes the gap noted in ADR-014.

## ADR-022 · Runtime player written in TypeScript, independent of Lemo's browser code
- **Decision:** `src/runtime/core.ts` (pure logic: scheduling, transitions, camera, events, wrapping, theme API, template API types) and `src/runtime/player.ts` (DOM glue) compile with the engine (`lib: DOM` added to tsconfig) to `dist/src/runtime/`, which the stager copies. The player does not import `/core/lib.js` or any other Lemo page code.
- **Why:** the renderer abstraction must be able to replace Lemo; Lemo is used only as a process-level renderer honouring the generic page contract (`READY`, `DUR`, `EV`, `TEXTS`, `render`). The pure core is unit-tested in Node.
- **Semantics:** one scene at a time (scenes tile the film); transitions `fade` (alpha), `wipe` (left-to-right clip), `cut`; the CRT names `redraw`/`afterglow` from v1 map to fade. Camera = zoom about a focus point, optional pan (`focusTo`). Text boxes are mapped through the camera and ids are scoped per scene (`<scene>/<id>`). A template error in `create` becomes a page error so renderers fail instead of producing blank frames (tested).

## ADR-023 · Stager: copies, refuses foreign folders, records hashes
- **Decision:** the stage folder contains `index.html`, `runtime/`, only the templates used, the theme, the project's declared assets (under `project/`) and `data/`. Files are copied (no symlinks: Lemo's static server checks paths lexically, and copies behave the same on Windows, WSL and Docker). An existing target must be empty or a previous stage (`stage.json` present); anything else is refused untouched. Identical inputs produce identical file hashes (tested), which phase 5 can use as cache keys.

## ADR-024 · Renderer abstraction with a Lemo adapter (no video yet)
- **Decision:** `Renderer { stills, exportEvents, readcheck }` with `capabilities.video = false` in this phase. `LemoRenderer` runs `core/render/still.mjs`, `events.mjs`, `readcheck.mjs` with the library as working directory and the stage as the "film" folder, through the shell-free process runner. Outputs go to the stage or a requested folder; nothing is written in the library (the integration test checks `git status` of the library afterwards).
- **Cross-OS finding:** the library's `node_modules` (pure-JS `playwright-core`) works from Windows and Linux; the Chromium headless shell is per-OS in each user's Playwright cache (both present at revision 1243). On Linux, `LD_LIBRARY_PATH` from `tools/env.sh` supplies `libnss3`/`libnspr4`.
- **CLI:** `reel templates`, `reel stage <project>`, `reel preview <project> --at t,t,…` (stage + stills + events + reading check).

## ADR-025 · Neutral explainer templates (first family)
- **Decision:** four Canvas 2D templates, all `api 1`, MIT, any theme: `explainer.title` (kicker, title with accent rule, subtitle, optional logo asset; cue `emphasize`), `explainer.bullets` (heading + ≤ 6 items revealed on `next-item` cues or evenly), `explainer.timeline` (axis, 2–8 events alternating above/below, highlight by param or `highlight` cue), `explainer.stat` (count-up number with locale-independent formatting `en`/`es`). Each reports texts for the reading check and declares its events (`whoosh`, `tick`, `pop`).
- **Tests:** a Node harness runs every template against a recording canvas and checks determinism, events inside the scene, declared event types and text boxes inside the frame; the integration test renders them in Chromium.

## ADR-026 · Native review (RDD) of phase 1 not executed
- **What happened:** after the phase-1 commits, `gentle_review assess` (workspace `reel-engine`, range `3a5f827..500aa79`) reported `reviewDue: true` (native risk high; signal `process_boundary` in `src/cli/reel.ts`). The ordinary START was blocked twice by input rules (an abbreviated base commit is refused; the full id was then used) and finally stopped with the provider's terminal transition **`managed_assets_outdated`**, whose only continuation is running `gentle-ai sync` (Gentle AI 4.4.0, `C:\Users\MAT-PROGRAM1\.pi\agent\npm\node_modules\gentle-pi\.gentle-ai\v4.4.0\gentle-ai.exe sync`).
- **Why it was not run:** `gentle-ai sync` rewrites the review harness's managed assets **outside this project** (in the user profile). The session rule is to ask before writing outside the project, and the user had not authorised it. `gentle-ai review mode status` (read-only) shows RDD `on (decided by default)`, with no global or clone-local setting.
- **Status:** the phase-1 range is **unreviewed** by the native reviewer; it is covered only by the writer's own tests (89 then). No dependency was added to the engine for review purposes.
- **To unblock (user's decision):** run `gentle-ai sync` once, then re-run the review for the pending ranges; or disable RDD for this clone with `gentle-ai review mode disable --scope clone`.

## ADR-027 · RDD (native review) disabled for this clone only
- **Decision (user-authorised, 2026-12-08):** `gentle-ai review mode disable --scope clone --cwd D:\Willian\Video\reel-engine` (Gentle AI 4.4.0). `gentle-ai sync` was **not** run (it rewrites managed tools outside the repository).
- **Scope, verified:** before — `global: unset, clone-local: unset` (effective on by default). After — in `reel-engine`: `clone-local: off`, effective off, `global: unset`; in the parent folder `D:\Willian\Video` (another repository): still `on (decided by default)`. The only files written are under `reel-engine/.git/gentle-ai/` (review-mode and review-transactions records, generation 1); no tracked file changed and no global configuration was touched.
- **What it does not mean:** it removes the automatic native-review gate only. Code review still happens: manual review of each phase's changes at the approval checkpoint, the full test suite on Windows and Linux, the TypeScript build, `reel doctor`, and the security rules already in force (shell-free process runner, path containment, licence and hash checks, no writes into Lemo-Opuscar). The ranges `3a5f827..500aa79` and `500aa79..ab7a11a` remain without native review (ADR-026).
- **Reversal:** `gentle-ai review mode enable --scope clone` in this folder.

## ADR-028 · Voice layer: providers, cache, manifest
- **Decision:** `VoiceProvider { name, synth(lines, outDir) }` with three implementations: `kokoro` (Lemo `core/tts/tts.py`, offline, default), `edge` (Lemo `core/tts/tts_zh.py`, online alternative), `file` (project recordings converted to 24 kHz mono WAV with ffmpeg). Lemo scripts are reused, not copied; they run with the engine's per-OS Python (`lemo.python`) and get UTF-8 I/O and the configured ffmpeg on `PATH`.
- **Voice choice:** the project's `voice.voice` for its provider; for any other provider (fallback, `--provider` override) the engine default for the language prefix (`voice.defaultVoices` in engine.config.json: Kokoro `em_alex`/`af_bella`, Edge `es-ES-AlvaroNeural`/`en-US-AndrewNeural`). Kokoro gets `speed × 0.92` (Lemo's natural pace) and a language code derived from the project language (`es`, `en-us`, `en-gb`).
- **Fallback:** when the primary provider fails for availability, network or execution reasons and `voice.fallback` names another provider, the missing lines are produced by it, marked `fallbackFrom`, with a `VOICE_FALLBACK` warning. Input errors (unknown voice) never fall back.
- **Cache and metadata:** one WAV per line in a shared cache `<paths.cache>/voice/<key>.wav`, `key = sha256(provider, voice, speed, lang, spoken text, recording hash)`. Only changed lines are synthesised again. Each run writes `build/<project>/voice/current/<line>.wav` and `voice.json` (`reel.voice/v1`: provider, voice, key, file, sha256, duration, sample rate, spoken text, cached flag, speech-check result). Durations are read from the WAV headers (`src/voice/wav.ts`), never estimated.

## ADR-029 · Speech check and word alignment
- **Decision:** the ASR adapter runs Lemo's `core/tts/asr_check.py` (faster-whisper) for word timestamps and transcripts, then judges each line with the engine's language-aware comparison (`src/voice/text.ts`: numbers spelled out in Spanish/English, accents, case and punctuation ignored, near-identical words matched; pass at ≥ 0.85). This replaces the script's English-only verdict that produced false mismatches in historia-ia.
- **Policy** (`voice.asr.policy`): `warn` (default) reports `ASR_MISMATCH` warnings, `fail` makes them errors and stops the run, `off` skips the check. If the check cannot run (model download blocked), `ASR_UNAVAILABLE` and word times are interpolated.
- **Alignment:** script words (what subtitles show) are aligned to recognised words with a Needleman–Wunsch pass on normalised words (similarity ≥ 0.7); unmatched words are interpolated between matched neighbours by length; times are monotonic and clamped to the clip.

## ADR-030 · Timeline Service with real durations; scenes and subtitles follow it
- **Decision:** `buildVoiceTimeline` places lines with the project's timing (lead, gap, tail, end hold), optional bar snapping (`timing.snapToBar` + `music.bpm`), real clip durations, absolute word times and the audio reference (`file`, `sha256`, `duration`) per line. Subtitle cues are cut from word times (≤ `maxRows × maxCharsPerRow`, default 2 × 42, breaking preferably after punctuation), use the script's spelling, are held ~0.4 s after the last word and never overlap. The SRT is written by Lemo's `core/render/srt.py`.
- **Additive contract changes (v1 stays compatible):** `reel.timeline/v1` gains optional `inputs` (narration and voice-settings hashes) and per-line `words` and `audio`; new engine-generated `reel.voice/v1`.
- **Staleness:** `reel stage/preview --timing auto|voice|estimate`. `auto` (default) uses the saved voice timeline only if its narration hash matches the project and every referenced WAV still has its recorded sha256; otherwise it falls back to the estimate with `VOICE_TIMELINE_STALE`/`MISSING` warnings. `voice` turns those into errors. Templates are untouched: they only receive scene times and cues, so changing the provider never changes a template.

## ADR-031 · Per-OS machine settings and tool paths
- **Decision:** `engine.local.json` may hold `win32` / `linux` / `darwin` sections merged after its common keys, so one working copy serves Windows and WSL. Tool and Python values containing a path separator are resolved relative to the config folder.
- **This machine:** Windows uses `.venv-lemo-win` (Python 3.14.0 — all voice wheels exist for cp314, including onnxruntime 1.32 and ctranslate2 4.9; `av` pinned < 19 by Lemo's requirements) and a portable FFmpeg 9.1 in `.tools/win/ffmpeg` (gyan.dev essentials, git-ignored); Linux uses `.venv-lemo-linux` (Python 3.12) and the static FFmpeg 7.0.2 in `../tools`. The engine's Python requirement is widened to `>=3.11 <3.15` after verifying 3.14 end to end (Kokoro + Whisper ran on it).

## ADR-032 · Python 3.12 on every platform (supersedes the 3.14 note in ADR-031)
- **Decision (user, 2026-12-08):** the engine pins Python **3.12** for Windows, Linux and the future VPS (`requirements.python = ">=3.12 <3.13"`). Python 3.14 stays installed on the Windows machine but is no longer used.
- **Windows setup without touching the system:** the official `python` 3.12.10 NuGet package (nupkg sha256 `0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8`) is unpacked into `.tools/win/python312/` (git-ignored; no installer, registry or PATH change). `.venv-lemo-win` is recreated from it with Lemo's `requirements.txt` + `requirements-voice.txt`; the previous 3.14 venv was kept aside as `.venv-lemo-win-py314` (git-ignored, safe to delete). Linux already used 3.12 and was not rebuilt.
- **Doctor:** `python` checks the system interpreter against 3.12 (Windows: `tools.python` → `.tools/win/python312/python.exe`; Linux: `python3.12`), and `lemo-venv` now also fails when the venv's own Python is not 3.12.

## ADR-033 · Voice traceability and cache key v2
- **Decision:** every line in `voice.json` records `provider`, `model`, `voice`, `language` and the exact `params` given to the provider, plus `engine.version` and `engine.cacheKey` at the top. Models are identified with content: Kokoro `kokoro-v1.0@onnx:<sha256/16>+voices:<sha256/16>` (hashes memoised by path, size and mtime in `<cache>/voice/model-hashes.json`), Edge `edge-tts@<client version>` (Microsoft's voices are an unversioned online service — noted as a reproducibility limit), recordings `recording`.
- **Cache key v2** = sha256 of `{v: 2, provider, model, voice, language, params, spoken text, recording sha256}`: any change in text, provider, model, voice, language or a parameter produces new audio; unchanged lines are reused. Keys from v1 are simply not found (one-time re-synthesis).
- **Contract:** additive optional fields in `reel.voice/v1` (`model`, `language`, `params`, `alignment`, `engine`); documents written before validate unchanged (tested).

## ADR-034 · Approximate alignment is explicit
- **Decision:** each timeline line and voice line carries `alignment`: `asr` (every word timed by Whisper), `partial` (some words interpolated) or `approximate` (no recogniser times; words spread by length). Any approximate line raises `ALIGNMENT_APPROXIMATE` (warning) naming the cause: speech check disabled, unavailable, or no recognised words. Templates and the runtime are unaffected; only subtitle precision changes.

## ADR-035 · Human recordings through provider "file"
- **Decision:** `voice.provider: "file"` takes one audio asset per narration line (any format ffmpeg reads; asset licence, provenance and sha256 apply as for any asset), converts it to 24 kHz mono 16-bit WAV and, unless `voice.trimSilence: false` (new optional project field), trims leading/trailing silence below −45 dBFS keeping short natural edges. The speech check and alignment work as for synthetic voices. Tested with padded 44.1 kHz stereo FLAC recordings.

## ADR-036 · Independence rules kept (phase 3 adjustments)
- Voice providers, templates and the runtime stay independent: providers only produce WAVs and metadata; the Timeline Service turns them into times; templates only see scene times and cues. No change in Lemo-Opuscar (checked with its `git status`), no LLM call in any engine path, RDD remains off only for this clone (ADR-027) with manual review at every approval checkpoint.

## ADR-037 · Audio engine layout: TypeScript orchestration, Python DSP, FFmpeg mastering
- **Decision:** `src/audio/` (TypeScript) builds the audio timeline, the registry, the cache key, runs mastering and QC and writes the report; `audio/reel_audio/` (Python, run with the per-OS Lemo venv: numpy, scipy, soundfile, soxr) renders effects and music, mixes and analyses; FFmpeg does loudness normalisation, limiting, AAC encoding and EBU R128 measurement. One JSON job in, one JSON result out (`audio/run.py`), through the shell-free process runner.
- **Reuse, not copies:** effects are Lemo-Opuscar's procedural foley (`core/audio/sfx.py`, imported read-only); each recipe reseeds its noise generator so a clip's bytes never depend on render order. Lemo's `mux.sh` is not used because it masters audio only while muxing a video (packaging is phase 5); our mastering applies the same principles (two-pass loudnorm, oversampled limiter, AAC re-check).
- **Formats:** work at 48 kHz in float64; every intermediate on disk is WAV PCM 24-bit (stems, premix, master); delivery is AAC-LC 192 kb/s 48 kHz stereo in `.m4a`. FFmpeg runs single-threaded with bitexact flags so identical inputs give identical files.

## ADR-038 · Audio timeline, registry and contracts
- **Audio Registry:** every source with kind (narration, music, sfx), origin, sha256, duration, rate and channels. Narration = the voice timeline's WAVs (exact bytes checked). External audio (recordings, music assets) is converted once to 48 kHz stereo PCM 24 and cached by its sha256.
- **Audio Timeline (`reel.audiotimeline/v1`, engine-generated):** narration clips at their line times; one music bed from 0 to the end with fades; one effect per scene event whose type the theme's `foley` map names (unmapped types such as `scene` stay silent and are reported, `SFX_UNMAPPED`); bus levels, ducking and mastering targets.
- **Report (`reel.audioreport/v1`):** inputs with hashes, cache key, stem gains and levels, measured ducking, both loudnorm passes and every limiter attempt, output files with sha256, QC checks and timings.
- **Additive v1 project fields:** `output.truePeak`; `music.asset`, `music.seed`; `audio.sfx {enabled, level}`, `audio.ducking {enabled, attack, release}`. Existing `output.loudness`, `music.preset/bpm/key/level/duck` keep their meaning. Engine defaults live in `engine.config.json` `audio` (−14 LUFS, −1 dBTP, voice RMS −20 dBFS, music −14 dB and effects −16 dB relative to the voice, ducking −9 dB with 80 ms attack / 600 ms release, AAC 192k, preset `ambient-pad`).

## ADR-039 · Events for effects come from the templates in Node, not from the renderer
- **Decision:** the audio stage loads each template module in Node and calls `events()` with the same context builder the browser player uses (`sceneContext`, moved into `runtime/core.ts`) and the same `collectEvents`; a deterministic width estimate replaces text measurement. So audio never needs Chromium. The template API already requires events not to depend on pixel-exact metrics; an integration test checks that the Node list equals the renderer's `window.EV` for both reference projects.

## ADR-040 · Music engine and effects
- **Music:** generated, sample-free beds — `ambient-pad` (i–VI–VII–v / I–vi–IV–V chord pad from detuned sines and harmonics, sub root, slow movement, low-passed) and `soft-pulse` (pad + quiet plucked arpeggio) — driven by key, tempo, seed and the film's duration, with fade-in and fade-out; `music.asset` uses a project recording instead (looped or cut to length); `none` disables music (and ducking).
- **Effects:** recipes `soft-whoosh`, `soft-tick`, `soft-pop`, `soft-ding`, `soft-thump` (plus the raw Lemo ones), normalised to −1 dBFS; the neutral theme maps `whoosh`, `tick`, `pop` to the soft variants. Repeated ticks alternate ±0.15 pan.

## ADR-041 · Mixing, ducking and measured results
- **Levels:** the narration bus is set so the RMS of its speech parts equals the target; music by RMS relative to the voice; effects by peak relative to the voice. A uniform headroom gain keeps the premix ≤ −1 dBFS (reported), so the PCM intermediate never clips.
- **Ducking:** sidechain from speech activity (10 ms envelope above −40 dBFS, 150 ms hold), smoothed with attack/release, applied to the music bus by the configured depth. It is **measured** on the same music signal under speech after vs before ducking (an earlier measurement against non-speech parts mixed in fades and the music's own dynamics and under-reported it); QC accepts ≥ 75 % of the target depth because of the attack/release ramps.

## ADR-042 · Mastering: loudness and true peak, configurable
- **Decision:** pass 1 `loudnorm` measures; pass 2 applies it in linear mode, then an `alimiter` at 4× oversampling (192 kHz) with the ceiling 0.3 dB under the true-peak target, back to 48 kHz → master WAV. The AAC is encoded from it and measured; if the AAC's true peak exceeds the target (codec inter-sample overs), the master is redone with the ceiling 0.5 dB lower, up to 3 times. Targets come from `output.loudness` / `output.truePeak` or the engine defaults (−14 LUFS, −1 dBTP).

## ADR-043 · Audio QC
- **Checks:** format (48 kHz, stereo, PCM 24), master and AAC duration vs timeline, integrated loudness (±0.5 ok, ±1 warn, beyond fail) for master and AAC, true peak of master and AAC, clipped runs (≥ 3 full-scale samples) in master and premix, clipped inputs (warning), NaN/Inf, DC offset, **unexpected silence** (≥ 1.5 s below −60 dBFS overlapping a time where a track is scheduled; fades and tails excepted), ducking depth, and effects placed vs mapped events. Any `fail` makes the run fail (exit 1) and is listed as `QC_<CHECK>` issues.
- **Tested on real audio:** a 4 s dropout, a hard-clipped signal and a project whose music asset is digital silence are all caught.

## ADR-044 · Audio cache and reproducibility
- **Decision:** the cache key is the sha256 of the audio engine version, engine version, FFmpeg version, the whole audio timeline (tracks, levels, ducking, mastering targets) and the sha256 of every registered source. A run with the same key and intact outputs (re-hashed) is served from the cache (`cached: true`); `--force` rebuilds. Generated music and effects have their own caches keyed by their parameters. Tested: a forced rebuild reproduces every output byte for byte; changing loudness/true peak misses the cache.
- **Limit:** byte identity is per machine/FFmpeg build (Windows FFmpeg 9.1, Linux 7.0.2 here); loudness and peak results agree within tolerance across them.

## ADR-045 · Production graph and prepare/run separation (phase 5)
- **Decision:** eight stages — prepare: `validate → voice → stage`; run: `render ← stage`, `audio ← voice`, `mux ← render, audio, voice`, `qc ← mux, render, audio, voice`, `finalize ← qc, mux, render, voice`. Each stage only wraps phase code (`validateProject`, `runVoice`, `stageProject`, `Renderer.video/stills`, `runAudio`, `muxMp4`, `finalQc`); nothing is re-implemented.
- **prepare** runs the prepare stages and writes `production/prepare.lock.json` (`reel.preparelock/v1`: identity and output hash per prepared stage). **run** refuses when the lock is missing or drifted, and marks the prepare stages **frozen**: it reuses them only if they are still up to date and otherwise stops with `PREPARE_STALE` — it never synthesises voice or re-stages by itself. `produce` = prepare + run. No stage calls an LLM.
- `audio` depends on `voice`, not on `stage`: scene events and times enter its identity through `planAudio`, so a visual-only scene edit leaves the audio valid while a moved cue invalidates it.

## ADR-046 · Orchestrator states, identities, integrity and resume
- **States:** `pending`, `running`, `completed`, `failed`, `skipped` (= a valid recorded result reused, with the reason "up to date (identity and output hashes match)").
- **Identity:** sha256 of `{stage, version, inputs, config, tools}` (each part also stored separately to explain changes) plus the **output hashes** of the dependencies. A dependency that reruns and writes the same bytes therefore does not invalidate what follows (tested).
- **Reuse requires:** same identity, the record belongs to this stage and version, every recorded output file exists and re-hashes to its sha256. Otherwise the stage reruns and the reason is recorded: `never ran`, `inputs/config/tools changed`, `dependency output changed: <ids>`, `output changed|missing: <path>`, `stage version changed`, `interrupted`, `previous run failed`, `forced`.
- **Outputs are deterministic files only** (no timings or cache flags inside): voice = `current/` WAVs + `timeline.json` + SRT; stage = the stage folder; render = `video.mp4` + `frames/` + `render.json` (timings kept in the record's `meta`); audio = `master.wav` + `<id>.m4a` + `audio-timeline.json`; mux = MP4 + `mux.json`; qc = `qc.json`; finalize = the delivered files.
- **Failures** stop only their dependants; independent branches continue (a failed render does not stop audio). **Resume** = run again: valid stages are skipped. A stage left `running` by a killed process is rerun with reason `interrupted`. `--force` (all or a list) reruns regardless; forcing prepared stages from `run` is refused. `--stage <id>` runs one stage when its dependencies are completed/skipped and still current (`DEPENDENCY_NOT_READY` otherwise).
- **Lock:** `production/lock.json` (pid, host); a live holder makes another run fail with `PRODUCTION_LOCKED`; a lock whose process is gone is taken over. **Cancellation** (Ctrl-C → AbortSignal) marks the running stage `failed` with `CANCELLED` and starts nothing else. State is written atomically (`state.json`, `reel.production/v1`, with run history).

## ADR-047 · Visual pipeline through the renderer adapter
- **Decision:** `Renderer.video()` added to the interface; `LemoRenderer` implements it with Lemo's `core/render/video.mjs` (headless Chromium, JPEG frames → x264 CRF 14 segments, lossless concat). Workers default to CPU count − 1 (max 6). The adapter passes the configured FFmpeg on `PATH` (`envWithTools`, shared with the Python environment) because Lemo's scripts call bare `ffmpeg`.
- **Samples** with `stills()`: a poster (40 % of the film), one frame every 5 s and one 0.6 s after each scene starts, all on exact frame boundaries. Times are passed with 5 decimals: rounding to 2 decimals rendered a different instant from the video frame (found by the sync check on a counting number).
- **Intermediate facts:** H.264, the project size and fps, frame count = round(dur × fps), pixel format **yuvj420p** (full range, inherited from the JPEG screenshots) — converted at delivery.
- **Stage assets:** the stager now copies only assets referenced by scenes (`resolved.assets` narrowed accordingly), so music or recordings never touch the visual stage.

## ADR-048 · MP4 muxer and delivery profile
- **Decision:** own FFmpeg muxer (Lemo's `mux.sh` re-masters audio and re-encodes video with grain, so it is not used). Video: one H.264 encode (`libx264`, preset `medium`, **CRF 18**, High profile, **yuv420p**, full→limited range with BT.709 matrix, primaries, transfer and range tags, `+faststart`) or `output.video: "copy"` to keep the intermediate stream (then yuvj420p, flagged as a QC warning). Audio: the phase-4 AAC is **stream-copied** — never re-normalised, limited or re-encoded; non-AAC input is refused. Subtitles: selectable `mov_text` track with an ISO 639-2 language tag, the external SRT kept beside the MP4; burned-in subtitles stay a separate render option (`subtitles.burnIn`). Metadata: title, language, comment, encoder; global metadata from inputs is dropped and bitexact flags keep files reproducible. Durations: no `-shortest`; the QC checks them.
- **Configuration:** `engine.config.json` `output` (technical only; fps and size come from the project).

## ADR-049 · AAC copy verification by packets
- **Decision:** the MP4 and the `.m4a` are different containers, so file hashes cannot be compared. The QC compares the sha256 of the **compressed audio packets** (`ffmpeg -c copy -f streamhash`) of the MP4's audio stream and of the mastered AAC; equal hashes prove a bit-exact copy. The parser accepts the stream-hash output of FFmpeg ≤ 7 (`0,a,SHA256=…`) and ≥ 8 (format v2 with `#` headers). Rate, channels, duration and a full decode are checked separately.

## ADR-050 · Final QC (`reel.finalqc/v1`)
- **Checks:** exists, size, readable, full decode without errors, container, video codec, pixel format, resolution, fps, frame count (±1), audio codec, 48 kHz, 2 channels, AAC packets identical, durations of video/audio/timeline (tolerance max(1 frame, 50 ms) + one AAC frame), start times, **sync**, subtitle track (mov_text + language), external SRT present, subtitle content (count, text, times ±20 ms, inside the film), loudness (±0.5 LU of the phase-4 target), true peak (≤ ceiling), phase-4 audio report OK.
- **Sync:** for each scene-change sample the MP4 frame at the expected time and its ±3 neighbours are compared with the renderer still (PSNR, tolerant to the CRF 18 encode). In sync = PSNR ≥ 30 dB at the expected frame; a clearly better match more than one frame away is reported as a shift ("shifted +12 frames"). Pixel identity is not required.
- **Effect:** any `fail` makes the `qc` stage fail (`QC_FAILED`); `finalize` then does not run and the production report says `complete: false`. `reel qc` re-runs the checks on the current package without touching stage records.

## ADR-051 · Production CLI
- `reel produce <p>` (prepare + run), `reel prepare <p>`, `reel run <p> [--stage <id>]`, `--force [stage,…]` on all three (no list = everything in that phase), `reel status <p>` (each stage: status, up to date or why not), `reel qc <p>`, `reel report <p>` (`reel.productionreport/v1`; also written to `out/<id>/production.json` when complete). Exit codes: 0 success / complete, 1 failed or incomplete, 2 usage or configuration error. Ctrl-C cancels cleanly. Existing commands are unchanged.

## ADR-052 · Contracts added in phase 5 (no source contract changed)
- New engine-generated: `reel.production/v1` (state), `reel.preparelock/v1`, `reel.render/v1`, `reel.mux/v1`, `reel.finalqc/v1`, `reel.productionreport/v1`, `reel.validation/v1` (prepare's validation record). Project, scenes, template and theme contracts are unchanged; existing projects produce without edits. Internal: `resolved.assets` now lists only scene-referenced assets; `Renderer` gained `video()`; engine config gained `output`, `render.frameEvery`, `render.posterAt`.

## ADR-053 · Phase 6: Blender Cycles CPU as the first experimental 3D renderer (approved, reduced scope)
- **Decision:** Blender 4.5.17 LTS headless with **Cycles CPU** is validated as the first *experimental* 3D renderer. Evidence (Windows, i7-10700K 8C/16T, one run): 1280×720, 24 fps, 120 frames, 64 samples + OIDN — **28.0 s per frame on average** (22.0–37.3 s), 56 min for 5 s of film, 1021 MB peak RAM, ~12 threads busy, 120/120 valid frames, clean picture, verified H.264 MP4. It is **not** declared the definitive 3D renderer.
- **Use:** short 3D shots (mainly 3–8 s), reusable through a frame-level cache with resume (atomic `.partial.png` + PNG validation, prototyped).
- **Not done on purpose:** no production integration (the prototype stays in `experiments/phase6-blender/`), no general `RendererAdapter` in `src/` (proposal only, `docs/PHASE6-DESIGN.md` §5). Lemo stays the 2D renderer; Three.js stays a candidate. Production pipeline, contracts and `Renderer` unchanged; the only shared change is `tsconfig.json` including `experiments/**/*.ts` (emitted JS for `src/` and `tests/` verified byte-identical).
- **Limits:** one machine, one scene, one setting, one run; no Linux or VPS timing.
- **Deferred research:** Cycles on Linux at 720p, Eevee at 720p on llvmpipe (runs headless without GPU, smoke-tested only), real interruption/resume at reference quality, Three.js with software WebGL (`docs/PHASE6-DESIGN.md` §14).

## ADR-054 · Local Render Agent (phase 7): independent, local, declarative
- **Decision:** the agent lives in `src/agent/` with its own binary `reel-agent`, imports only shared infrastructure (Process Runner, `which`, version helpers, contract registry) and nothing from the production pipeline or Lemo. No network, no ports: the coordinator (7.2+) is a folder with a lock.
- **Contracts:** `reel.agentconfig/v1`, `reel.agentjob/v1`, `reel.agentcapabilities/v1`, registered additively in `src/contracts/registry.ts` (existing kinds and the contract-id pattern unchanged; hence letters-only kinds instead of dotted names). Jobs are closed declarative manifests producing PNG sequences only; templates come from a controlled registry pointing at repository scripts pinned by sha256 — `reference-orbit@1` is the phase 6 scene itself.
- **Home:** `%LOCALAPPDATA%\ReelEngine\Agent` (Windows), `$XDG_DATA_HOME/reel-engine/agent` or `~/.local/share/reel-engine/agent` (Linux); `REEL_AGENT_HOME` / `agent.local.json` override it (`build/agent/` for development).
- **Diagnostics:** hardware detection reports facts and degrades to `unknown`; backends are usable only after a real Blender render, one process and one timeout per backend. The agent is usable when Cycles CPU is verified; failed GPU backends are classified individually; Eevee is exploratory. The capability report is cached under a fingerprint of Blender, OS, CPU, memory, cgroup limits and GPUs/drivers.

## ADR-055 · Local Coordinator and Job State Manager (increment 7.2)
- **Truth and history:** per job, `state.json` (`reel.agentjobstate/v1`) is authoritative for the current state and `events.jsonl` (`reel.agentjobevent/v1`, hash-chained) is the audit trail; every transition appends the event first, then writes the state atomically, as a compare-and-set on `revision`. `job.json` (`reel.agentjobrecord/v1`) is immutable and embeds the manifest by `$ref` to `reel.agentjob/v1`. `queue.json` (`reel.agentqueue/v1`) is a derived, rebuildable index. Locks use `reel.agentlock/v1`; `coordinator status --json` uses `reel.agentcoordinator/v1`. Kinds are letters-only (registry pattern unchanged).
- **States:** `queued → validating → ready | failed`, `cancelling → cancelled`, and `running`, `interrupted`, `succeeded` prepared for 7.3. Terminal states are never reopened. A structurally invalid manifest is rejected without creating a job; an environment validation failure creates a job in `failed`.
- **Locks:** `coordinator.lock` (creation, queue, recovery) and `job.lock` (one short read-modify-write of state + events) only; the long-running executor will hold a separate execution lease (7.3) and never `job.lock`, so cancellation never waits for a render. Order coordinator → job. Waits default to 5000 ms (configurable), then exit 3. A lock is stale only when its holder is provably gone on the same host — never by age; `recover` breaks dead locks, other-host locks only with `--break-lock <instanceId>`.
- **Concurrency:** validation runs without locks and may only move `validating → ready | failed` if state and revision are unchanged; a cancel during validation writes `cancelling` at once and a late validation can never overwrite `cancelling` or `cancelled`. `job status` reads optimistically with revision checks (brief lock as fallback) and never reports `INTEGRITY_FAILED` for a write in progress.
- **Recovery:** only certain repairs — state behind by one complete valid event is reconciled; an incomplete last event line is backed up and only that line truncated. State ahead of the history, a broken chain before the last line or a manifest hash mismatch are `INTEGRITY_FAILED`, with files preserved and no invented events.
- **Idempotency and hashing:** same id + same manifest returns the existing job; different manifest is `JOB_ID_CONFLICT`; nothing is ever replaced. Manifest hashes use RFC 8785 (JCS) canonical JSON implemented without dependencies (I-JSON input, UTF-16 key order, ECMAScript number and string serialisation), verified with fixed hashes on Windows and Linux.

## ADR-056 · Blender Execution Engine (increment 7.3)
- **Scope:** Cycles CPU only, through the pinned `reference-orbit@1` (phase 6 `scene.py`, unchanged). GPU and Eevee jobs are refused; when the backend is unavailable or unverified the job stays `ready` and the reason is reported. MP4 stays outside the agent.
- **Lease:** ownership of an execution is a separate file (`execution.lease`, `reel.agentlease/v1`) created with `wx` before a compare-and-set `ready → running`; a failed CAS removes only our own lease; the terminal state is written before the lease is removed. `job.lock` stays a millisecond lock and cancellation never needs the lease. No atomicity between lease and state is assumed: every crash window is a state `recover` classifies.
- **Identity:** executor (instanceId, PID, hostname, processStart) and child (PID, processStart from `/proc` or CIM `CreationDate`, marker `--reel-execution <executionId>` in its command line). Only children verified by start time and marker are killed; a reused PID or missing information never leads to a kill or a state change. Windows' `taskkill /T` limits when the parent is gone are documented and measured, not declared solved.
- **Progress and publication:** progress in `progress.json` (atomic, informational). Frames are validated and hashed as they arrive; publication goes through a hidden `.publish-<executionId>` folder and an atomic rename to `artifacts/result` that never overwrites; a result is finished only when the job is `succeeded` and every hash verifies. Defaults: threads 0, stallSec 900, timeout from the manifest, RAM monitoring off, `work/` removed after success, logs kept.
- **Recovery and resume:** `recover` turns dead executions into `interrupted` (or `cancelled` if cancelling), never `succeeded`, and removes orphan leases; `job resume` is explicit, checks the attempt identity (manifest, template, Blender, backend, profile) and every reused frame, and never mixes frames of incompatible attempts.
- **Runner:** one additive option `onSpawn(pid)`, verified by a differential test.

## ADR-057 · Import published Blender frames as `media.sequence`
- **Decision:** route A uses a Canvas 2D template that awaits every `assets.image` in `create()` before READY, checks image type and equal nonzero dimensions (natural size in the browser; the width/height of the stub loader when the audio stage builds scenes in Node, `src/audio/events.ts`), and renders deterministically with contain/cover sizing. `fps` clamps before its offset and holds the last frame; `stretch` maps the scene duration across the sequence; `loop` repeats. The separate `reel-bridge import` reads a consistent JobStore view, accepts only published succeeded `reference-orbit@1` PNG jobs, verifies artifacts identity and hashes, copies/re-hashes frames into a temporary project, validates through phase 5, and renames into place without intentional overwrite.
- **Project shape:** one Spanish narration section, Kokoro voice, no music, and one scene using `media.sequence@^1.0.0`. Source metadata records generated license, Blender version, job/execution, template hash and artifacts hash.
- **Limits:** all frame images are loaded before READY, so decoded image memory grows with sequence size; this deliberately favours deterministic readiness over lazy frame loading. Narration length determines scene duration and is approximate (about 10 seconds for the approved sample narration), not a hard ten-second timing guarantee. This bridge imports only already-published frames and never runs Blender or `reel produce`.
- **Frame timing:** the frame index uses a 1e-3 frame margin, because stills for QC samples are requested with 5 decimals (2/24 arrives as 0.08333) while the video uses full-precision k/fps; both map to frame k.
- **Known debt (phase 5, not fixed):** `src/production/orchestrator.ts:339` computes each stage descriptor (for audio: `planAudio` → `extractEvents`) outside the per-stage `try/catch` (lines 350-377). An exception there skips the `failed` record and `result.ok = false`, while the `finally` (lines 382-388) writes `runRec.ok = true` (initial value, line 324): `state.json` records a successful run although the CLI exits with code 2. Fixing it needs a separate, approved change.
