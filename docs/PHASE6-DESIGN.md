# Phase 6 design — 3D evaluation and a renderer-independent architecture

Status: **approved with reduced scope** (2026-12-09). Everything executable lives in `experiments/`; the production pipeline (phases 0–5), its contracts and its tests are not changed. Section 12 holds the measured evidence and the approved decisions; section 14 lists the deferred research.

## 1. Scope

- Evaluate three ways of producing pictures: **Blender headless** (Cycles CPU first, Eevee separately), **Three.js in Chromium/WebGL**, and the existing **Lemo/Canvas 2D** renderer.
- Propose how Reel Engine can host several renderers without the Core depending on any of them.
- Not in scope: production integration, an asset library, template migration, phase 7.

## 2. What exists today (inspection at `c6bf2ed`)

| Piece | Where | Reusable for 3D |
|---|---|---|
| Renderer interface | `src/render/renderer.ts` (`Renderer`, `RendererCapabilities` = stills/events/readcheck/video) | The *idea* yes; the methods are page-shaped (`stageDir`, `window.EV`, `readcheck`) |
| Renderer adapter | `src/render/lemo.ts` (`LemoRenderer`: still.mjs, events.mjs, readcheck.mjs, video.mjs) | Pattern: tools run as processes, library read-only, outputs only in requested folders |
| Process Runner | `src/process/runner.ts` (no shell, `.cmd` refused, tail capture, timeout, `AbortSignal`, tree kill, `onLine`) | Yes, unchanged — Blender is one more process |
| Tool environment | `src/process/env.ts` (`envWithTools`), `src/process/which.ts` | Yes |
| Media facts | `src/render/probe.ts` (`probeMedia`) | Yes, to verify any intermediate video |
| Orchestrator / cache | `src/production/orchestrator.ts` (identity = inputs + config + tools + version + dependency output hashes; integrity re-hash; resume; lock; cancel) | Yes — a 3D render is one more stage or one more input of `render` |
| Stages | `src/production/stages.ts` (`render` hard-wires `LemoRenderer`, writes `video.mp4` + `frames/` + `render.json`) | Downstream (`mux`, `qc`) only needs `video.mp4` + samples: the seam is here |
| Contracts | `schemas/v1/*`, `src/contracts/*` (project, scenes, template, theme, resolved; engine-generated reel.*/v1) | Unchanged in this phase |
| Config | `engine.config.json` `render.renderer` (string, only `lemo` today) | Hook for a future default |
| CLI | `src/cli/reel.ts` | Unchanged; the prototype has its own CLI |

Tools found on the development machine (i7-10700K 8C/16T, 31.8 GB RAM, Intel UHD 630; WSL: 16 threads, 15 GB):
- **Blender:** not installed. Installed for this phase: official portable **4.5.17 LTS** (Windows zip, Linux tar.xz) into `.tools/` (git-ignored), sha256 checked against blender.org's published list. LTS chosen for a production VPS: fixed feature set and long bug-fix support; 5.3.1 exists and is noted in risks.
- **Chromium:** Playwright `chromium_headless_shell-1243` (Windows and Linux) used by Lemo; Lemo ships **three 0.170.0** and can force software WebGL (`LEMO_ANGLE=swiftshader`), which is what a CPU-only VPS gets.
- **FFmpeg:** 9.1 (Windows), 7.0.2 (Linux), as in phase 5.

## 3. Proposed architecture

```
                 Core (unchanged ideas, no renderer knowledge)
 manifests ─► resolver ─► RenderPlan: shots[] (time range, renderer id, scene source, params)
                               │
                  ┌────────────┼────────────────┐
                  ▼            ▼                ▼
            LemoAdapter   BlenderAdapter   ThreeAdapter      ← each declares capabilities,
            (page, 2D)    (.py/.blend, 3D) (page + WebGL)       validates its own extension,
                  │            │                │               renders to a RenderArtifact
                  └────── RenderArtifact (frames | video) ──────┘
                               │
                 normalise (FFmpeg: profile, pixel format, colour tags) ─► concat ─► video.mp4 + samples
                               │
                      mux / qc / finalize (phase 5, unchanged)
```

- **Unit of rendering = shot**: a contiguous frame range rendered by exactly one renderer. Today a whole film is one Lemo shot; a 3D scene would be a Blender shot between two Lemo shots.
- **The seam is the intermediate video.** Phase 5 downstream (`mux`, `qc`, `finalize`) already consumes only `render/video.mp4`, `render.json` and samples; keeping that output means no downstream contract changes when renderers are added.
- **Adapters are looked up by id** from a small registry; the Core never imports Blender or Three.js code. A missing tool makes the adapter report itself unavailable (`doctor`), never a crash at import time.

## 4. Responsibilities

| Core | Adapter |
|---|---|
| Timeline, shots and frame ranges (seconds → frames, fps) | Turning one shot into pictures |
| The render profile (size, fps, colour, pixel format) | Honouring the profile or refusing it (`validate`) |
| Identities, cache, resume, lock, cancellation (orchestrator) | Declaring what its identity depends on (tool version, scene files, settings) |
| Process policy (Process Runner, timeouts, signals) | Building argument arrays, parsing its own progress protocol |
| Verifying artifacts (frame count, size, integrity, hashes) | Writing complete files only (temp + rename) |
| Normalising and concatenating artifacts (FFmpeg) | Nothing about FFmpeg delivery |
| Errors as `EngineError` codes | Mapping tool exits/output to those codes |

## 5. Common render contract (conceptual — not a schema yet)

```ts
interface RenderProfile {            // universal: every renderer must honour or refuse it
  width: number; height: number; fps: number;
  frames: { start: number; end: number };      // inclusive, film frame numbers
  colour: 'srgb-bt709';                        // display-referred output, tagged BT.709 at encode
  alpha: false;                                // no compositing in this phase
}
interface RenderScene {               // one shot
  id: string;
  renderer: string;                   // 'lemo' | 'blender' | 'three' …
  source: { files: string[] };        // everything the picture depends on (hashed for identity)
  params: Record<string, unknown>;    // universal, validated by the scene/template contract
  ext?: Record<string, unknown>;      // renderer-specific, validated only by that adapter (ext.blender, ext.three)
}
interface RendererCapabilities {
  output: 'frames' | 'video';
  singleFrame: boolean;               // can render frame N alone (stills, samples, resume)
  resumable: boolean;                 // skips frames already complete
  deterministic: 'bit-exact' | 'visual' | 'none';
  events: boolean; readcheck: boolean;   // page-only today
  compute: 'cpu' | 'gpu' | 'cpu-or-gpu'; // what it needs on a CPU-only VPS
  costClass: 'ms' | 'seconds' | 'minutes'; // per frame, for scheduling and estimates
}
interface RendererAdapter {
  readonly id: string;
  capabilities(): RendererCapabilities;
  probe(): Promise<{ available: boolean; version?: string; detail: string }>;
  validate(scene: RenderScene, profile: RenderProfile): Issue[];
  identity(scene: RenderScene, profile: RenderProfile): Promise<Record<string, unknown>>;
  render(scene: RenderScene, profile: RenderProfile, o: { outDir: string; frames?: number[]; signal?: AbortSignal; onProgress?(p: RenderProgress): void }): Promise<RenderResult>;
}
interface RenderArtifact {
  kind: 'frames' | 'video';
  dir?: string; pattern?: string;                       // frames: e.g. frame_%04d.png
  frames: Array<{ n: number; file: string; sha256: string; bytes: number }>;
  file?: string; sha256?: string;                       // video
}
interface RenderResult {
  artifact: RenderArtifact;
  rendered: number[]; reused: number[];
  timings: { initMs: number; renderMs: number; perFrameMs: number[] };
  stats?: { peakRssMb?: number; cpuSeconds?: number };
  log: string[];
}
```

**Universal vs extension** — universal: size, fps, frame range, colour/pixel output, the shot's time range, files that define the picture, text the viewer must read (for subtitles/readcheck later). Extension: Blender engine (Cycles/Eevee), samples, denoiser, light paths, threads, `.blend`/script; Three.js ANGLE backend, post-processing passes, supersampling; Lemo page specifics (`window.EV`, `TEXTS`). No automatic translation between renderers: a scene authored for Blender is rendered by Blender.

The existing `Renderer` interface stays as is: `LemoRenderer` would be wrapped by a `LemoAdapter` (output `video`, events/readcheck true) when integration happens — not in this phase. *Whether to introduce `RendererAdapter` in `src/` is decided from the evidence (section 12).*

## 6. 2D page scenes vs 3D scenes

| | Lemo / Canvas 2D (and Three.js page) | Blender |
|---|---|---|
| Time model | continuous `render(t)` in seconds; any instant | integer frames of an animation; keyframes |
| Cost per frame | tens of ms (screenshot) | seconds (Cycles), less with Eevee |
| Authoring | JS templates + JSON params | Python scene script or `.blend` + params |
| Text | crisp DOM/canvas text, readcheck | 3D text or none; on-screen text better as a 2D overlay |
| Sound events | `window.EV` from the page | must come from the scene params / timeline, not the renderer |
| Determinism | screenshots: same machine ⇒ same pixels | Cycles with fixed seed: to be measured |
| Output | JPEG screenshots → x264 segments | PNG frames (lossless) → x264 |

Consequence: 3D shots should not own text or sound events; those stay in the Core timeline and the 2D layer.

## 7. Capabilities per renderer (expected; confirmed in section 12)

| | Lemo 2D | Three.js (Chromium) | Blender Cycles CPU | Blender Eevee |
|---|---|---|---|---|
| CPU-only VPS | yes | software WebGL (SwiftShader) — speed/stability to measure | yes (native) | needs an OpenGL/Vulkan context — to test without GPU |
| Single frame | yes (still.mjs) | yes | yes | yes |
| Resume per frame | no (whole video) | no (whole video) | yes (frame files) | yes |
| Photoreal light | no | approximate | yes | approximate |

## 8. Swapping renderers

- The renderer is chosen **per shot**, by the scene/template that needs it (a future optional `renderer` field), with `render.renderer` in engine config as the default. Not implemented now; no contract changes in this phase.
- `validate` checks at prepare time that the chosen adapter is available on this machine and accepts the profile. **No silent fallback**: a 3D shot never becomes a 2D one.
- Swapping the implementation of one renderer id (e.g. a newer Blender) changes that shot's identity through the tool version, so only its shots re-render.

## 9. FFmpeg integration

- Frames artifact → intermediate per shot: `ffmpeg -framerate <fps> -start_number <n> -i frame_%04d.png -c:v libx264 -crf <q> -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709 -color_range tv`. PNG is RGB (full range); the conversion to limited-range BT.709 happens once, explicitly (phase 5 inherited yuvj420p from Lemo's JPEGs).
- Shots are normalised to one profile and joined with the concat demuxer; phase 5 `mux` re-encodes once at delivery (CRF 18) as today.
- Verification with `probeMedia`: codec, size, fps, frame count.

## 10. Processes, errors and cancellation

- Every tool runs through `runProcess` (argument arrays, no shell, timeout, `AbortSignal` with tree kill).
- Blender: `blender -b --factory-startup -noaudio --python-exit-code 3 --python <script> -- <args>`; factory startup ignores the user's preferences/add-ons so runs are reproducible; the exit code distinguishes a Python failure from a Blender crash.
- **Progress protocol**: the scene script prints machine lines (`REEL_READY`, `REEL_FRAME n ms`, `REEL_STATS {json}`) read through `onLine`.
- **Atomic frames**: each frame is rendered to `*.partial.png` and renamed when complete, so an interrupted run never leaves a file with a final name; partials are removed at the next start.
- **Frame validation** after every run: every expected frame exists, PNG signature, IHDR size equals the profile, IEND chunk present (detects truncation). Missing or corrupt frames are named.
- Error codes (prototype): `CONFIG_INVALID`, `BLENDER_NOT_FOUND`, `RENDER_FAILED`, `RENDER_TIMEOUT`, `CANCELLED`, `FRAMES_MISSING`, `FRAMES_CORRUPT`, `ENCODE_FAILED`.

## 11. Future cache strategy

- Shot identity (orchestrator, as phase 5): renderer id + adapter version + tool version/build + scene source hashes + params/ext + profile.
- **Frame-level reuse inside a shot** for slow renderers: a frame file is valid when the shot identity is unchanged and the file passes validation; a rerun renders only missing frames (cost class `seconds`/`minutes` justifies it; Lemo does not need it).
- Cache keys never depend on timings or machine-specific paths; bit-exact determinism (measured) decides whether frame hashes can also prove reproducibility or only visual equivalence.

## 12. Evidence and decisions

Prototype: `experiments/phase6-blender/` (procedural scene, no external assets: cyclorama stage, metal/plastic/emissive sculpture, key/rim/fill area lights, camera orbiting ~120°, object rotation + bob; TypeScript runner on the Process Runner; atomic PNG frames; PNG validation; FFmpeg encode + probe; CLI). Prototype tests: 9/9 on Windows and 9/9 on Linux (config validation, frame validation, exit codes, real Blender render, single frame, resume, cancellation, Python error, encode refused with a missing frame).

**Measurement 1 — Cycles CPU, Windows** (Blender 4.5.17 LTS, i7-10700K 8C/16T, 1280×720, 24 fps, frames 1–120, 64 samples, OIDN denoise, seed 1, threads auto):

| Metric | Value |
|---|---|
| Total wall time (render + validate + encode) | 3361 s (56 min) for 5 s of film |
| Render time | 3358 s |
| Per frame | avg 28.0 s, min 22.0 s, p95 31.4 s, max 37.3 s |
| Scene setup inside Blender (`REEL_READY`) | 60 ms (process start not included; `blender --version` takes ~2.4 s on Linux) |
| Peak RAM (working set) | 1021 MB |
| CPU | 40 767 CPU-s, 1214 % average (≈ 12 of 16 threads busy) |
| Frames | 120/120 valid (signature, 1280×720 IHDR, IEND), 0 partial files left |
| Sizes | PNG frames 95.0 MB total (~790 KB each); MP4 728 KB |
| MP4 | H.264 High, yuv420p, 1280×720, 24 fps, 120 frames, 5.000 s, start 0 |
| Stability | one process, exit 0, no retries |
| Visual quality | clean after denoising (no visible noise), soft shadows, correct metal/emissive response; reviewed on frame 60 |

Cost model: ≈ 11–12 minutes of CPU wall time per second of 720p24 film on an 8-core desktop. A typical 4-vCPU VPS would be roughly 2–3× slower (estimate, not measured).

**Other findings (smoke level, not full measurements):**
- **Eevee on Linux without a display** renders through Mesa **llvmpipe** (software OpenGL) when `LIBGL_ALWAYS_SOFTWARE=1` — i.e. Eevee *can* run on a CPU-only VPS if Mesa (EGL + llvmpipe) is installed. Verified at 64×36; speed and quality at 720p **not measured**.
- **Eevee on Windows** uses the Intel UHD 630 GPU: not representative of a CPU-only VPS.
- Blender on Linux needed `libSM`/`libICE` (X11 session libraries) even in background mode; on a VPS they come from the distribution packages.
- Prototype tests exercised single-frame render, resume (only missing/corrupt frames rerendered), cancellation and partial-file cleanup with real Blender at tiny cost on both OS.

**Not measured (stopped by the user for time):** Cycles on Linux at 720p, Eevee at 720p (Windows GPU and Linux llvmpipe), a real interruption + resume at reference quality, and Three.js in Chromium with software WebGL (only inspected: Lemo ships three 0.170.0 and supports `LEMO_ANGLE=swiftshader`).

**Measurement limits:** one machine (8-core desktop, Windows), one scene, one quality setting, one run; no VPS, no Linux timing, no repeat runs for variance. RAM and CPU were sampled once per second from the process table, so short peaks can be missed.

**Approved decisions (phase 6 closure):**
1. **Blender 4.5.17 LTS with Cycles CPU is validated as the first experimental 3D renderer** — not declared the definitive 3D renderer: there is not enough evidence to choose one (no Linux, Eevee or Three.js measurements).
2. **Intended first use: short 3D shots, mainly 3–8 s, reusable through the cache.** At an average of **28 s per 1280×720 frame**, long 3D sequences are not viable on a CPU VPS.
3. **Short shots are viable only with frame-level cache and resume**: the atomic `.partial.png` + PNG validation + render-only-missing-frames pattern of the prototype is the basis.
4. **Blender is not integrated into the production pipeline.** The prototype stays isolated in `experiments/phase6-blender/`. When integration happens, the seam is the intermediate video already consumed by phase 5 `mux`/`qc` (frames → FFmpeg → H.264 yuv420p BT.709), so no downstream contract has to change.
5. **No general `RendererAdapter` in `src/` yet.** Section 5 stays a proposal; it is revisited when a mixed film (2D shot + 3D shot) is attempted.
6. **Lemo remains the existing 2D renderer**; **Three.js remains a candidate pending evaluation.**

## 13. Technical risks

- Cycles CPU cost per frame on a small VPS (measured: ~28 s per 720p frame on 8 cores ⇒ ~56 min per 5 s; a smaller VPS is slower).
- Linux numbers are missing: WSL Cycles was not measured; a real VPS run is still needed before committing to a server size.
- Eevee and WebGL need a graphics context; a CPU-only VPS gives only software rasterisers (llvmpipe / SwiftShader) or nothing.
- Blender is ~400 MB per OS and its Python API changes between major versions (pin an LTS).
- Determinism across machines/thread counts is not guaranteed for path tracing + denoising.
- Colour management (Blender view transform vs BT.709 tags) can shift colours if not explicit.
- Lemo's renderer is page-oriented; a combined 2D + 3D film needs shot concatenation (future), not changes to Lemo.

## 14. Deferred research (not defects, not blockers)

| Item | Why it matters | Starting point |
|---|---|---|
| Cycles CPU on Linux at 720p (ideally on the target VPS) | real server cost; WSL/VPS speed differs from Windows | `node dist/experiments/phase6-blender/src/cli.js all --config experiments/phase6-blender/configs/reference.json` |
| Eevee at 720p on Linux with llvmpipe (no GPU) | may be much cheaper than Cycles; runs headless (smoke-tested at 64×36) | `configs/eevee.json` with `LIBGL_ALWAYS_SOFTWARE=1`, no `DISPLAY` |
| Real interruption + resume at reference quality | prototype tests cover it only at tiny cost | `render --timeout` then `render --resume` |
| Three.js in Chromium with software WebGL (SwiftShader) | candidate for cheap stylised 3D through the existing Lemo path | Lemo three 0.170.0, `LEMO_ANGLE=swiftshader` |
| Committed test for the phase-5 `snapToBar` tempo branch | follow-up noted in the phase 5 validation | `narrationHash` in `src/timeline/service.ts` |
