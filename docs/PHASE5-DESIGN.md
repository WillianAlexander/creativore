# Phase 5 design — orchestrator, stage cache, MP4 packaging (for review)

Status: **proposal**. Nothing in this document is implemented yet.

## 1. Findings from the current code

| Area | Current state | Consequence for phase 5 |
|---|---|---|
| Visual render | `Renderer` has `stills/exportEvents/readcheck`; `capabilities.video = false`. Lemo's `core/render/video.mjs` renders frames in headless Chromium, pipes JPEG (q95) to x264 (`medium`, CRF 14, `yuv420p`) per worker segment and concatenates losslessly. Frames are not kept on disk. | Add `video()` to the `Renderer` interface and implement it in `LemoRenderer` by calling `video.mjs`. No second renderer. "Frames" = sampled frames (poster + one every N s) rendered with `stills()`; the full frame sequence stays inside the intermediate video. |
| Lemo `mux.sh` | Re-runs two-pass loudnorm (fixed −14 LUFS / −1.2 dBTP), re-encodes AAC 256k and re-encodes video with grain. No subtitles, no metadata. | Not used: it would re-master audio (phase 4 owns mastering) and put creative parameters in the muxer. Own FFmpeg muxer with **audio stream copy** of the phase-4 AAC. |
| Stager | Copies **every** project asset into the stage. | A music asset change would change the stage and invalidate the render. Change: copy only assets referenced by scenes (`resolved.assets` = referenced ones). Contract-compatible (field meaning narrows to "assets the scenes use"). |
| Phase caches | Voice: per-line audio cache. Audio: whole-mix cache key (timeline + source hashes). Render: none. | Orchestrator identities sit **above** these caches (they decide whether to call a stage at all); the inner caches stay as they are. |
| Audio planning | `runAudio` builds timeline, registry (generating music/effects), key, then mixes. | Split into `planAudio()` (timeline + identity, no audio generation) and the existing execution, so the orchestrator can know whether audio is stale without doing audio work. |

## 2. Production graph

```
                         ┌──────────── prepare ────────────┐   ┌──────────────── run ─────────────────┐
project.json ─► validate ─► voice ─► stage ──────────────────►─► render ─────┐
scenes.json         │                  │                       │             ├─► mux ─► qc ─► finalize
templates/themes    │                  └───────────────────────┼─► audio ────┘
assets              └─(all)                                     │
                                         prepare.lock.json ─────┘ (run refuses if prepared inputs changed)
```

| Stage | Reuses | Depends on | Outputs (under `build/<id>/`) |
|---|---|---|---|
| `validate` | `validateProject` (phase 1) | — | `production/validate.json` |
| `voice` | `runVoice` (phase 3) | validate | `voice/` (WAVs, voice.json, timeline.json, SRT) |
| `stage` | `stageProject(timing: voice)` (phase 2) | voice | `stage/` (index.html, runtime, templates, theme, data, stage.json) |
| `render` | `Renderer.video` + `stills` → Lemo `video.mjs`/`still.mjs` | stage | `render/video.mp4`, `render/frames/*.jpg`, `render/render.json` |
| `audio` | `runAudio` (phase 4) | voice, stage (events/times) | `audio/` (stems, master.wav, `<id>.m4a`, report.json) |
| `mux` | new FFmpeg muxer | render, audio, voice (SRT) | `package/<id>.mp4`, `package/mux.json` |
| `qc` | new final QC (+ phase-4 audio report) | mux | `qc/qc.json` (`reel.finalqc/v1`) |
| `finalize` | copy only | qc (must pass) | `out/<id>/<id>.mp4`, `subtitles_<lang>.srt`, `poster.jpg`, `production.json` |

`prepare` = validate → voice → stage, then writes `production/prepare.lock.json` (stage identities + output hashes). `run` = render → audio → mux → qc → finalize; it first recomputes the prepare identities and refuses with `PREPARE_STALE` if any prepared input changed. `produce` = prepare + run. No stage calls an LLM; network is only used by voice (Edge TTS, first Whisper download) inside prepare.

## 3. Stage identity and cache

Each stage computes, **before executing**, `identity = sha256({stage, stageVersion, inputs, config, tools, deps})`:

- `inputs`: hashes of exactly the data the stage reads; `config`: the stage's relevant settings; `tools`: versions of external tools it calls (FFmpeg version, Lemo commit, Chromium headless revision, Python, voice models); `deps`: the **output hashes** of the stages it depends on (not their identities), so a dependency that re-runs and produces identical bytes does not invalidate its dependants.

| Stage | inputs / config that enter its identity |
|---|---|
| validate | project.json, scenes.json, used template folders, theme folder, project asset files |
| voice | narration fields (narration hash), voice settings, recordings' sha256, voice cache-key version, Lemo commit |
| stage | resolved scenes (computed cheaply by resolving), used template + theme file hashes, referenced assets |
| render | stage.json file list, fps, size, renderer id, Lemo commit, Chromium revision, FFmpeg version |
| audio | `planAudio` result: audio timeline (events, times, levels, ducking, mastering targets), narration WAV hashes, music spec (preset params or asset sha256), effect recipes, audio engine version, FFmpeg version |
| mux | render video sha256, AAC sha256, SRT sha256 (if enabled), output profile, metadata, FFmpeg version |
| qc | MP4 sha256, QC version and tolerances |
| finalize | MP4 + QC report hashes |

**Reuse:** a stage is `skipped` (reused) when its recorded identity equals the new one and every recorded output still exists with its recorded sha256 (integrity check). Otherwise it runs. `--force` (all) or `--force <stage>` reruns regardless; dependants then rerun only if the forced stage's outputs changed.

**Required invalidation behaviour (tested):**
- Change only the music (preset/asset/level/duck): validate re-hashes (cheap), voice/stage/render **skipped**; audio, mux, qc, finalize rerun.
- Change a scene's visual parameter (title text): stage and render rerun; audio **skipped** (same events and times → same audio timeline); mux/qc/finalize rerun.
- Change a scene's event (cue moved to another line): stage, render, audio, mux… rerun.
- Change narration text: voice and everything after rerun (voice's per-line cache re-synthesises only that line).

## 4. Orchestrator

- **States:** `pending`, `running`, `completed`, `failed`, `skipped` (up-to-date result reused, with `reason`). Stages after a failure stay `pending`.
- **State file:** `build/<id>/production/state.json` (`reel.production/v1`): run id, per stage status, identity, start/end, duration, cached flag, outputs with sha256 and bytes, error (code, message, tool stderr tail), and a history of runs.
- **Resume:** `reel run` always resumes: completed stages with matching identities are skipped; a stage found `running` (interrupted process) is treated as `pending`; it starts at the first stage that is not up to date.
- **Single stage:** `--stage <id>` runs that stage if all its dependencies are `completed`/`skipped` and still valid; otherwise `DEPENDENCY_NOT_READY` naming the missing ones.
- **Concurrency guard:** `production/lock` with pid + host; a lock whose process is gone is taken over; a live one makes a second run fail (`PRODUCTION_LOCKED`).
- **Atomicity:** stages write into a temporary folder or temp files and rename on success; a failed stage leaves its previous outputs intact.
- **Errors and timings:** each stage records duration; the production report sums them.

## 5. Visual pipeline

`render` calls `Renderer.video(stageDir, {fps, size, workers, out})` (Lemo: `video.mjs`, workers default from CPU count, max 6), then `stills()` for the poster (default at 40 % of the film, configurable) and sample frames every `render.frameEvery` seconds (default 5). `render.json`: renderer name, Lemo commit, Chromium revision, workers, wall time, frame count, and ffprobe facts of the intermediate (codec, size, fps, duration, frames). CPU only (Canvas 2D; WebGL/three would fall back to SwiftShader and be warned about already).

## 6. Muxer and output profile

FFmpeg, one command, inputs: intermediate video, phase-4 AAC (stream **copy** — the mastered audio is not touched), SRT (soft subtitles, `mov_text`, ISO 639-2 language tag) when `project.subtitles.srt` is true.

Delivery profile in `engine.config.json` `output` (overridable per machine; not creative):
`container mp4 · video libx264, preset medium, crf 18, profile high, pix_fmt yuv420p, BT.709 tags, +faststart · audio copy (AAC 48 kHz from phase 4) · subtitles mov_text`.
Resolution and fps come from `project.output` (the render already uses them); the muxer re-encodes video once to the delivery profile (intermediate is CRF 14) or copies it when `output.video = "copy"`. Metadata: title, language, project id, engine version, Lemo commit, creation time is **not** written (keeps files reproducible). Durations are respected: no `-shortest`; QC checks the difference.

## 7. Final QC (`reel.finalqc/v1`)

Checks, each `ok/warn/fail` with value and limit: file exists, non-empty, ffprobe reads it and a full decode pass reports no errors; container; video codec h264, pix_fmt yuv420p, resolution = project output, fps = project fps, frame count ≈ dur × fps (±1); audio codec aac, 48 kHz, 2 channels; audio stream bytes identical to the phase-4 AAC; durations: video vs audio vs timeline (tolerance max(1 frame, 50 ms)); sync: both streams start at 0 and **the MP4's picture at two scene boundaries matches the renderer's still at the same time** (PSNR ≥ 35 dB); subtitles: stream present iff enabled, cue count, text and times equal the SRT, last cue inside the film; loudness of the MP4 audio = phase-4 target (±0.5 LU) and true peak ≤ ceiling; phase-4 audio QC passed. Any `fail` → `qc` stage `failed` → `finalize` does not run and the production is not complete.

## 8. CLI

```
reel produce <project> [--force [stage]] [--json]       prepare + run (full production)
reel prepare <project> [--force [stage]] [--json]       validate → voice → stage, writes prepare.lock.json
reel run <project> [--stage <id>] [--force [stage]] [--json]   render → audio → mux → qc → finalize (resumes)
reel status <project> [--json]                          stage table: status, identity match, time, outputs
reel qc <project> [--json]                              run the final QC again on the current MP4
reel report <project> [--json]                          final production report (out/<id>/production.json)
```
Existing commands stay unchanged.

## 9. Contracts

New engine-generated contracts: `reel.production/v1` (state + report), `reel.preparelock/v1`, `reel.finalqc/v1`, `reel.render/v1` (render metadata), `reel.mux/v1`. Additive changes: `engine.config.json` `output` and `render` keys; `Renderer.video` (interface); `resolved.assets` narrowed to referenced assets. No change to project/scenes/template/theme contracts.

## 10. Implementation units, tests first

| Unit | Tests written first | Commit |
|---|---|---|
| U1 | stager copies only referenced assets (music asset change keeps the stage identical) | `fix(stage): copy only the assets scenes use` |
| U2 | `Renderer.video` on a 3-s fixture project: real MP4, size/fps/frames | `feat(render): render the intermediate video through the renderer adapter` |
| U3 | orchestrator with fake stages: graph validation (cycles, unknown deps), topological order, statuses, failure stops dependants, resume after failure/interruption, single-stage with/without deps, identity reuse, integrity (tampered output reruns), force, lock | `feat(production): add the stage orchestrator with identities, state and resume` |
| U4 | `planAudio` identity unchanged by visual-only scene edits, changed by music/event edits | `refactor(audio): split planning from execution` |
| U5 | muxer on synthetic media (lavfi video + tone AAC + SRT): streams, copy of audio bytes, subtitles, metadata, durations | `feat(package): mux video, mastered audio and subtitles into MP4` |
| U6 | final QC positive/negative on synthetic MP4s (wrong fps, wrong rate, missing subs, truncated/corrupt file, A/V length mismatch, shifted picture) | `feat(qc): add final audiovisual QC` |
| U7 | stage wiring + prepare/run separation + lock staleness | `feat(production): wire phases 1–4 into prepare and run stages` |
| U8 | CLI commands | `feat(cli): produce, prepare, run, status, qc, report` |
| U9 | real integration on demo-neutral and neural-net-en: full produce, MP4 facts, sync, subtitles, QC; music-only change, visual-only change, event change, failure + resume, forced rebuild, timings — Windows and Linux | `test(production): end-to-end productions and invalidation` + ADRs/README |

Each unit: tests → implementation → full suite on Windows and Linux → `git diff` review (paths, shell use, writes outside build/out) → small commit.

## 11. Open questions for the reviewer

1. Delivery video: re-encode once to CRF 18 (smaller files; one extra encode) **or** copy the CRF 14 intermediate (no generation loss, ~2× larger)? Proposal: re-encode, `copy` available by config.
2. Soft subtitles (`mov_text`) in the MP4 plus the `.srt` beside it, with burned-in subtitles still controlled by `subtitles.burnIn` (phase 2). Proposal: yes.
3. Scene-change effects (pending from phase 4): keep silent (no foley for `scene`). Proposal: keep silent in this phase.
