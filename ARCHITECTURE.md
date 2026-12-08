# Reel Engine — Architecture (design proposal, v0.1)

Status: **proposal, awaiting approval**. No production code yet. Lemo-Opuscar is used as an external, read-only production library.

Reel Engine turns a fully prepared project (JSON manifests + reusable templates) into a finished MP4 on a local machine or a Linux VPS. An LLM agent (Pi / Claude) is used only to *prepare* projects; once a project is prepared, the pipeline runs end to end with zero LLM calls.

---

## 1. Findings: what Lemo-Opuscar gives us

Library root (`$LIB`): `D:\Willian\Video\lemo-opuscar` (commit `439b98a`). Everything under it stays untouched.

### 1.1 Reusable directly (called as-is through their CLI)

| Module | Path | Contract we rely on |
|---|---|---|
| Static server + page loader | `core/render/serve.mjs`, `page.mjs`, `browser.mjs` | Serves `$LIB` at `/` and an external film dir at `/@film/`; path check is lexical (`resolveRequest`). Page contract: `window.READY`, `render(t)`, `DUR`, `EV`, `TEXTS(t)` |
| Frame renderer | `core/render/video.mjs` | `node video.mjs <dir> --fps --workers --size --q --out`; JPEG → ffmpeg segments → lossless concat; lock files; exit 0/1/2 |
| Stills | `core/render/still.mjs` | `<dir> <t…> --range --out --size --q` |
| Event export | `core/render/events.mjs` | writes `{dur, ev}` from `window.DUR/EV` |
| Reading-time QC | `core/render/readcheck.mjs` | uses `window.TEXTS(t)` |
| Contact sheets | `core/render/sheet.py` | `out.jpg img… --cols --w` |
| SRT export | `core/render/srt.py` | `cues.json [{t0,t1,text}]` → `.srt` |
| Master/mux | `core/render/mux.sh` | `video.mp4 mix.wav out.mp4 [fps] [grain]`; two-pass loudnorm −14 LUFS, TP limiter, atomic write |
| TTS offline | `core/tts/tts.py` (Kokoro) | `lines.json [{id,text,voice,speed,lang}]` → `<id>.wav` + `dur.json` |
| TTS online | `core/tts/tts_zh.py` (edge-tts) | same layout; `voice`, `rate`, `pitch`, `say`; cache in `.cache/` |
| Speech check | `core/tts/asr_check.py` (faster-whisper) | → `words.json` word timestamps; exit 1 on mismatch |
| Foley synthesis | `core/audio/sfx.py` | Python import: `click`, `thump`, `whoosh`, `compress`, `limit`, `add(buf,x,at,gain,pan)` |
| Sampled instruments | `core/audio/sampler.py` (+ `tools/fetch.sh`) | Python import; `--need` pre-fetch; `credits(names)` |
| Plucked strings | `core/audio/pluck.py` | Python import (needs `deps music`) |
| Picture helpers | `core/lib.js`, `core/post/crt.js`, `core/three/post.js` | ES modules loaded from `/core/...` |
| Install / doctor | `plugin/skills/lemo-opuscar/scripts/setup.sh` | `deps [voice] [music]`, prints `LIB=` and missing tools |
| Style knowledge | `styles/<slug>/STYLE.md`, `style.json` | read-only reference for template authors (CC BY-NC text — see risks) |

### 1.2 Needs an adapter (behaviour exists, interface does not fit an engine)

| Gap | Why | Adapter |
|---|---|---|
| A film is a hand-written `index.html` | Engine needs data-driven pages | **Runtime page** (`runtime/player.html`) that loads `timeline.json` + resolved scenes and dispatches `render(t)` to template modules |
| Film dir must contain everything under `/@film/` | Templates live outside `$LIB` and outside the project | **Stager**: assembles `build/<projectId>/stage/` (player, templates, fonts, assets, data) and passes that dir to Lemo tools |
| No timeline builder in core | Each film writes its own | **Timeline service** (generalised from `historia-ia/build_timeline.py`): narration → bar-snapped sections → subtitle cues |
| No generic score/mix | Each film writes its own `mix.py` | **Audio engine** (Python) built on `sfx.py`/`sampler.py`: score presets + foley map + ducking + RMS balance |
| TTS split by provider/language | Two scripts, same output | **Voice provider adapter** choosing `tts.py` or `tts_zh.py` per project |
| `asr_check.py` compares non-CJK languages with English rules | Spanish numerals/names show as mismatches | **ASR adapter**: run it, then apply engine-side normalisation (number words, accents, `asr` overrides) to decide pass/fail |
| CLI tools print human text | Engine needs structured results | **Process runner** capturing exit code, stdout/stderr, timings, output files → `StageResult` JSON |
| No QC report | Checks are prose in `DIRECTOR.md §11` | **QC module**: ffprobe, `ebur128`, `blackdetect`, readcheck, ASR summary → `qc.json` |

### 1.3 Not reused
Maintainer tools (`tools/publish.sh`, `release.py`, `films_repo.sh`, `web_cuts.sh`, `site_media.sh`, `directory.py`) and the style demos' code (reference only, never copied into templates verbatim).

---

## 2. Architecture diagram

```
                 ┌──────────────────────────── PREPARE (LLM allowed) ─────────────────────────────┐
                 │  Pi / Claude agent                                                              │
                 │   writes project.json, scenes.json, content/*, (optionally new templates)       │
                 │   calls:  reel validate | reel plan | reel preview   (JSON in / JSON out)       │
                 └───────────────────────────────┬────────────────────────────────────────────────┘
                                                 │  "prepared" = validated + locked (project.lock.json)
                 ┌───────────────────────────────▼──────────── EXECUTE (no LLM) ───────────────────┐
                 │                          reel-engine (Node/TS)                                  │
                 │                                                                                  │
 project.json ──►│ Project Manager ──► Scene Resolver ──► Timeline Service ──► Stager               │
 scenes.json  ──►│  (load, validate,     (bind content     (voice durations,     (build/<id>/stage │
 templates/   ──►│   lock, hash)          to templates)     bar grid, cues)        player+data)     │
                 │        │                                     ▲                      │           │
                 │        ▼                                     │                      ▼           │
                 │   Pipeline Orchestrator (stages, cache by input hash, resumable, events log)     │
                 │        │                 │                    │                     │           │
                 │        ▼                 ▼                    ▼                     ▼           │
                 │   Audio Engine (Py)   Voice adapter        Renderer adapter      QC module      │
                 │   score/foley/mix     tts.py | tts_zh.py   events/still/video    ffprobe/ebur128 │
                 │        │              asr_check.py         readcheck/sheet       blackdetect     │
                 │        └───────────────┬──────────────────────────┘                             │
                 │                        ▼                                                        │
                 │                 Master adapter → core/render/mux.sh → FFmpeg 7                  │
                 └────────────────────────┬────────────────────────────────────────────────────────┘
                                          ▼
                   out/<id>.mp4 · poster.jpg · subtitles_<lang>.srt · CREDITS · qc.json · run.log
                                          ▲
   Lemo-Opuscar $LIB (read-only): core/render/*, core/tts/*, core/audio/*, core/lib.js, Chromium (Playwright)
```

---

## 3. Folder structure (independent of Lemo-Opuscar)

```
reel-engine/
  ARCHITECTURE.md
  package.json · tsconfig.json · .env.example        # LIB, CACHE_DIR, RENDER_WORKERS, VOICE_PROVIDER…
  engine.config.json                                 # pinned LIB path + expected Lemo commit, defaults
  schemas/
    project.schema.json  scenes.schema.json  template.schema.json  theme.schema.json  timeline.schema.json
  src/                                               # TypeScript backend
    cli/            reel.ts                          # entry: validate | plan | prepare | run | preview | qc | doctor | status
    project/        loader.ts  validator.ts  lock.ts  hash.ts
    scenes/         resolver.ts  bindings.ts  registry.ts        # template registry + param validation
    timeline/       build.ts  grid.ts  cues.ts
    stage/          stager.ts                                    # assembles build/<id>/stage
    render/         lemo.ts (process runner)  events.ts  stills.ts  video.ts  readcheck.ts  sheet.ts
    audio/          bridge.ts                                    # spawns Python audio engine with a job JSON
    voice/          provider.ts  kokoro.ts  edge.ts  asr.ts
    master/         mux.ts  srt.ts
    qc/             probe.ts  loudness.ts  black.ts  report.ts
    pipeline/       orchestrator.ts  stages.ts  cache.ts  log.ts
    shared/         types.ts  errors.ts  paths.ts
  audio/                                             # Python, runs with $LIB/.venv/bin/python
    reel_audio/     __main__.py  score.py  presets/  foley.py  mix.py  ducking.py
  runtime/                                           # browser side, copied into each stage
    player.html  player.js  grid.js?  text.js  camera.js  post/      # generic dispatcher, no content
  templates/                                         # reusable scene templates (content-free)
    <template-id>/  template.json  template.js  preview.json  README.md
  themes/
    <theme-id>/     theme.json  fonts/  (optional post shader params)
  projects/                                          # user projects (data only)
    <project-id>/   project.json  scenes.json  content/  assets/  voice/overrides.json
  build/                                             # generated, git-ignored, cacheable
    <project-id>/   stage/  voice/  audio/  frames?/  cache.json  run.log
  out/
    <project-id>/   <id>.mp4  poster.jpg  subtitles_<lang>.srt  CREDITS  qc.json
  tests/            schema/  timeline/  adapters/ (contract tests against $LIB)  e2e/ (tiny 5-s project)
  docker/           Dockerfile  (Node 22, ffmpeg 7 static, Chromium deps, Python 3.12 venv)
```

`$LIB` is referenced by absolute path from `engine.config.json` or `REEL_LIB`; nothing is copied out of it.

---

## 4. Data contracts

### 4.1 `project.json` (what to make: content, voice, output)
```jsonc
{
  "$schema": "../../schemas/project.schema.json",
  "id": "historia-ia",
  "version": 1,
  "title": "La historia de la inteligencia artificial",
  "language": "es-ES",
  "output": { "width": 1920, "height": 1080, "fps": 24, "grain": 0, "loudness": -14, "container": "mp4" },
  "theme": "crt-amber",                              // themes/<id>
  "voice": {
    "provider": "edge",                              // "edge" | "kokoro" | "file"
    "voice": "es-ES-AlvaroNeural", "rate": "-4%",
    "asr": { "enabled": true, "model": "small", "policy": "warn" }   // "fail" | "warn" | "off"
  },
  "music": { "preset": "analog-minor", "bpm": 84, "key": "A minor", "level": -10, "duck": -8 },
  "subtitles": { "burnIn": true, "srt": true, "maxRows": 2 },
  "timing": { "sectionLead": 3.0, "lineGap": 0.75, "sectionTail": 1.6, "endHold": 7.0, "snapToBar": true,
              "targetDuration": 300, "tolerance": 15 },
  "narration": [                                     // the script; ids are the anchors scenes use
    { "id": "s01_01", "section": "hook", "text": "¿Pueden pensar las máquinas?" },
    { "id": "s03_02", "section": "turing", "text": "En 1950 publicó un artículo…", "say": null, "asr": null }
  ],
  "sections": [ { "id": "hook", "title": "Gancho" }, { "id": "turing", "title": "Turing, 1950" } ],
  "content": {                                       // free-form data bound into scenes
    "milestones": [ { "year": 1950, "label": "TURING" }, { "year": 1956, "label": "DARTMOUTH" } ],
    "elizaChat": [ { "who": "ELIZA", "text": "HOLA. ¿QUÉ TE PREOCUPA?" }, { "who": "TÚ", "text": "ESTOY TRISTE.", "human": true } ]
  },
  "assets": [ { "id": "logo", "path": "assets/logo.png", "license": "own" } ],
  "credits": { "extra": [] }
}
```

### 4.2 `scenes.json` (how it looks: structure, no hard-coded copy)
Scenes reference templates and **bind** parameters to `project.json` via expressions; times are anchors on narration ids, never absolute seconds.
```jsonc
{
  "$schema": "../../schemas/scenes.schema.json",
  "scenes": [
    {
      "id": "turing-test",
      "section": "turing",                           // scene lives inside this section's time span
      "from": "s03_03", "to": "@section.end",        // anchors: "<lineId>", "<lineId>>", "<lineId>+0.5", "@section.start|end"
      "template": "terminal.dialogue",               // templates/<id>
      "params": {
        "header": "[1950] TURING.SYS",
        "lines": { "$bind": "content.turingChat" },  // binding into project content
        "cols": 120,
        "cursor": true
      },
      "camera": { "move": "push", "z": [1, 1.2], "focus": "center", "ease": "ss" },
      "transition": { "in": "redraw", "out": "afterglow" },
      "cues": [ { "at": "s03_04", "action": "emphasize", "target": "title" } ],
      "sfx": "auto"                                  // template-declared events → foley map
    }
  ]
}
```
Rules: scenes tile each section without gaps (validator enforces); every `$bind` must resolve; every anchor must exist in `narration`.

### 4.3 `template.json` (reusable, content-free scene type)
```jsonc
{
  "id": "terminal.dialogue", "version": "1.0.0",
  "kind": "2d",                                      // "2d" | "webgl" | "three"
  "themes": ["crt-amber", "crt-green"],              // compatible themes (or "*")
  "params": { /* JSON Schema for params, e.g. header:string, lines:[{who,text,human?}], cols:int */ },
  "duration": { "min": 3, "fits": "anchor" },        // "anchor" = stretches to the scene span
  "emits": ["key", "tick", "enter", "redraw"],      // sound event types it can emit
  "fonts": ["theme"], "readcheck": true,
  "styleRef": "lemo:ascii-crt"                       // documentation link only, no copied text
}
```
`template.js` (ES module, browser):
```ts
export function create(ctx: SceneContext, params: Params): SceneInstance;
interface SceneInstance {
  render(local: number): void;                       // deterministic, local seconds since scene start
  events(): SoundEvent[];                            // precomputed, local times
  texts(local: number): TextBox[];                   // for readcheck
}
```
`SceneContext` gives the template the theme (palette, fonts), the grid/canvas API, `lib.js` helpers (`/core/lib.js`), its time span, anchor resolver (`ctx.at("s03_04")` → local seconds) and seeded RNG. Templates never read files or the network.

### 4.4 `theme.json`
Palette ramps, fonts (self-hosted, OFL), glyph ramp, post-process (`crt`, `grain`, `none`), LOG/subtitle style, and the foley/score defaults that fit it (`foley: "crt-terminal"`, `music: "analog-minor"`).

### 4.5 Generated artifacts (engine-owned)
| File | Producer | Shape |
|---|---|---|
| `build/<id>/voice/lines.json` | Voice adapter | Lemo TTS input `[{id,text,voice,rate,say}]` |
| `build/<id>/voice/wav/{<id>.wav,dur.json,words.json}` | `tts*.py`, `asr_check.py` | Lemo outputs |
| `build/<id>/timeline.json` | Timeline service | `{dur,bpm,sections[{id,t0,t1}],lines[{id,t0,t1}],cues[{t0,t1,text,rows,words}]}` |
| `build/<id>/resolved.json` | Scene resolver | scenes with bound params and absolute `t0/t1` |
| `build/<id>/stage/` | Stager | `index.html` (player) + `templates/` + `theme/` + `data/` |
| `build/<id>/events.json` | `events.mjs` | `{dur, ev:[{t,type,…}]}` |
| `build/<id>/audio/job.json` → `mix.wav`, `stems/` | Audio engine | job lists voice placements, events, music preset, levels |
| `out/<id>/qc.json` | QC | probe, loudness, black segments, readcheck, ASR summary, pass/fail |
| `build/<id>/cache.json` | Orchestrator | stage → input hash, outputs, duration, status |

---

## 5. Module responsibilities and interfaces (TypeScript)

```ts
// shared/types.ts
type StageName = 'validate'|'voice'|'asr'|'timeline'|'resolve'|'stage'|'events'|'preview'|'render'|'audio'|'master'|'qc'|'package';
interface StageResult { stage: StageName; ok: boolean; skipped?: 'cached'; inputHash: string;
                        outputs: string[]; ms: number; warnings: string[]; error?: EngineError }
interface EngineError { code: string; message: string; stage: StageName; hint?: string; tool?: { cmd: string; exit: number; stderrTail: string } }

// project/  — Project Manager
interface ProjectManager {
  load(dir: string): Promise<Project>;                         // project.json + scenes.json + content
  validate(p: Project): ValidationReport;                      // JSON Schema + cross refs (anchors, bindings, templates, assets, licences)
  lock(p: Project): Promise<ProjectLock>;                      // freezes inputs: file hashes, template versions, LIB commit
  status(id: string): Promise<RunStatus>;
}

// scenes/  — Scene engine (Node side)
interface TemplateRegistry { list(): TemplateMeta[]; get(id: string): TemplateMeta; validateParams(id: string, params: unknown): Issue[] }
interface SceneResolver { resolve(p: Project, tl: Timeline): ResolvedScene[] }   // binds content, converts anchors → absolute times

// timeline/
interface TimelineService { build(p: Project, voice: VoiceResult): Timeline }  // bar grid, gaps, cues, target duration fit

// voice/
interface VoiceProvider { synth(lines: VoiceLine[], outDir: string): Promise<VoiceResult> }   // wraps tts.py | tts_zh.py | user files
interface AsrChecker { check(lines: VoiceLine[], wavDir: string, policy: AsrPolicy): Promise<AsrReport> }  // words.json + normalised verdicts

// render/  — Renderer adapter (thin wrappers over $LIB/core/render/*)
interface Renderer {
  exportEvents(stageDir: string): Promise<EventsFile>;
  stills(stageDir: string, times: number[], outDir: string): Promise<string[]>;
  video(stageDir: string, o: { fps: number; workers: number; size: string; out: string }): Promise<string>;
  readcheck(stageDir: string): Promise<ReadcheckReport>;
  sheet(images: string[], out: string): Promise<string>;
}

// audio/  — Audio engine bridge (Node → Python, one JSON job, one JSON result)
interface AudioEngine { mix(job: AudioJob): Promise<AudioResult> }   // spawns $LIB/.venv/bin/python -m reel_audio job.json

// master/ and qc/
interface Master { mux(video: string, mix: string, out: string, fps: number, grain: number): Promise<LoudnessReport> }  // mux.sh
interface QC { run(out: string, ctx: QcContext): Promise<QcReport> }

// pipeline/
interface Orchestrator { run(projectId: string, o: { from?: StageName; to?: StageName; force?: StageName[] }): AsyncIterable<StageResult> }
```

Process runner rule: every Lemo tool is invoked with `cwd = $LIB`, absolute paths, the env from `engine.config.json` (PATH with ffmpeg 7/node, `LD_LIBRARY_PATH` if needed, `RENDER_SLOTS`), a timeout, and its exit code mapped to `EngineError.code`.

### Browser side (runtime/player.js)
Implements the Lemo page contract once for all projects: loads `data/resolved.json`, `data/timeline.json`, theme and template modules; sets `DUR`, `EV` (collected from every scene instance's `events()` before `READY`), `TEXTS`, and `render(t)` → active scene(s) + transitions + subtitle strip + theme post-process. Library helpers come from `/core/lib.js` and `/core/post/crt.js` (served from `$LIB`), not copied.

### Python side (audio/reel_audio)
- `score.py`: presets (`analog-minor`, `ambient-pad`, `sampled-strings`…) rendered from the timeline's sections/bar grid; uses `sampler.py` when a preset needs instruments.
- `foley.py`: event type → `sfx.py` recipe map, per theme.
- `mix.py`: voice placement, compression, RMS balance (voice ≈ +10 dB over music), ducking, stems, `mix.wav`. Loudness normalisation is left to `mux.sh`.

---

## 6. Production flow

```
reel validate <id>      schema + cross-reference check                      (no side effects)
reel prepare <id>       validate → voice → asr → timeline → resolve → stage → events → preview
                        → writes project.lock.json  ⇒ project is "prepared"
reel run <id>           render → audio → master → qc → package      (zero LLM calls; resumable)
reel preview <id> --at 12,40,95 | --sheet     stills / contact sheet from the stage
reel status <id>        stage table from cache.json
reel doctor             node/ffmpeg/python/Chromium/LIB commit/voice models check
```

Stage details:
1. **validate** — JSON Schemas, anchors exist, bindings resolve, templates/themes installed, param schemas pass, assets present with licence.
2. **voice** — build `lines.json` from `narration` (+ `say` overrides) → `tts_zh.py`/`tts.py` (cached by text/voice/rate hash, the scripts already cache).
3. **asr** — `asr_check.py` → `words.json`; engine normalisation decides pass/warn/fail per `voice.asr.policy`.
4. **timeline** — durations + timing policy → `timeline.json`; fits `targetDuration ± tolerance` by adjusting gaps/holds, else reports.
5. **resolve** — bind content into scene params; anchors → absolute times; tiling check.
6. **stage** — copy player, used templates, theme, fonts, assets and data into `build/<id>/stage/` (copy, not symlink: the server's sandbox check is lexical, copies avoid surprises on Windows/WSL and Docker).
7. **events** — `events.mjs` on the stage.
8. **preview** (prepare only) — stills per scene + contact sheet for agent/human review; `readcheck.mjs`.
9. **render** — `video.mjs --workers N`.
10. **audio** — Python job → `mix.wav`.
11. **master** — `mux.sh` → MP4 at −14 LUFS.
12. **qc** — ffprobe (codec, size, fps, duration ≈ `timeline.dur`), `ebur128`, `blackdetect`, readcheck, ASR summary → `qc.json`; non-zero exit on hard failures.
13. **package** — `out/<id>/`: MP4, poster, SRT, CREDITS (template + theme + voice + sampler credits), qc.json.

Caching: each stage hashes its inputs (files + relevant config + tool versions). Re-running after changing only narration text re-runs voice→…→package; changing only music re-runs audio→master→qc.

---

## 7. Agent ↔ engine communication

Principle: the agent never drives Chromium, FFmpeg or Python directly; it edits **data** and calls the **engine CLI**, which answers in JSON.

| Channel | Use |
|---|---|
| CLI `reel <cmd> --json` | Primary. Every command prints one JSON document (`StageResult[]`, `ValidationReport`, `QcReport`) on stdout; human logs go to stderr / `run.log` |
| Files | Agent writes `projects/<id>/project.json`, `scenes.json`, `content/*`; may author new `templates/<id>/` (then `reel template test <id>` renders its `preview.json`) |
| Skill doc for Pi/Claude | `reel-engine/AGENT.md` (phase 5): how to write manifests, list of templates and their params, the validate → preview → fix loop, the "prepared" hand-off |
| Optional MCP server (later) | Same commands exposed as tools (`reel_validate`, `reel_preview`, `reel_run`, `reel_status`) for agents without shell |

Hand-off contract: `reel prepare` succeeds and writes `project.lock.json` (input hashes, template versions, LIB commit, voice files). From then on `reel run` needs only the lock + local tools; the agent is no longer needed (including on a VPS worker).

Token economy: templates are written once (LLM) and reused; per-video LLM work is limited to `project.json` + `scenes.json` (a few KB). The engine returns compact JSON summaries and contact-sheet paths, never raw logs.

---

## 8. Dependencies

| Layer | Dependency | Notes |
|---|---|---|
| Engine | Node 22, TypeScript, `ajv` (JSON Schema), `execa` or `child_process`, `zod` optional | No Playwright import of our own at first: rendering goes through Lemo's tools (which bundle `playwright-core`) |
| Library | Lemo-Opuscar at a pinned commit, `setup.sh deps voice` (+ `music` when a preset needs it) | Read-only |
| Browser | Chromium headless shell via Playwright (`~/.cache/ms-playwright`) + system libs (`libnss3`, `libnspr4`, fonts) | VPS without GPU: 2D fine, WebGL/three slow (SwiftShader) |
| Audio | `$LIB/.venv`: numpy, scipy, soundfile, soxr; kokoro-onnx, edge-tts, faster-whisper (voice tier); numba (music tier) | Engine Python package runs in that venv; no second venv unless a template needs extra packages |
| Media | FFmpeg ≥ 7 + ffprobe (static build OK) | `mux.sh` refuses older versions |
| Network (optional) | edge-tts (Microsoft online), Hugging Face (first Whisper download), GitHub Releases (sample libraries, Kokoro model) | Offline mode: provider `kokoro`, pre-fetched models |

---

## 9. Technical risks

| Risk | Impact | Mitigation |
|---|---|---|
| Lemo CLI/contract changes on update | Adapters break | Pin commit in `engine.config.json`; adapter contract tests (`tests/adapters`) run on a 5-s fixture before upgrading |
| Licence: Lemo code MIT, docs/STYLE.md CC BY-NC 4.0 | Commercial use of style text / derived prompts | Templates are original code; STYLE.md only as reference link (`styleRef`); review LICENSE before commercial/SaaS use |
| edge-tts is an unofficial online service | Outage, ToS limits, no SLA | Voice provider abstraction; Kokoro offline fallback; cache WAVs in the lock |
| ASR check is English-normalised for Spanish | False failures | Engine normalisation + `asr` overrides + policy `warn` by default for non-EN/ZH |
| Template quality is LLM-authored | Broken/ugly scenes | `template test` with preview fixtures, readcheck, contact sheet, param schemas; templates versioned and reviewed once |
| Determinism (random, fonts loading, time) | Frame mismatches across workers | Template lint (no `Math.random`/`Date`), seeded RNG via context, fonts preloaded before `READY` |
| Server sandbox / `/@film/` mount | Assets outside stage → 403 | Stager copies everything the page needs into the stage |
| WebGL without GPU on VPS | Slow renders | Prefer `kind: "2d"` templates; `RENDER_SLOTS`; GPU VPS only for `three` templates |
| Chromium system libs on minimal Linux | Launch failure | Dockerfile with deps; `reel doctor` checks `ldd` |
| Disk/CPU (7k frames, models ~1 GB) | Slow/full VPS | Segment cleanup by Lemo, build dir GC, worker count from CPU count |
| Duration drift vs target | Off-length videos | Timeline fitting step + QC tolerance |
| Concurrency (several projects) | Resource contention, lock clashes | One `--out` per run (Lemo locks), `RENDER_SLOTS`, job queue in phase 6 |

---

## 10. Implementation plan (phases)

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Bootstrap** | `reel-engine/` skeleton, TS config, `engine.config.json` (LIB path + commit), process runner, `reel doctor` | `reel doctor --json` reports node/ffmpeg/python/Chromium/LIB status correctly |
| **1. Contracts** | JSON Schemas (project, scenes, template, theme, timeline), loader, validator with cross-refs, `reel validate` | Schema tests + invalid fixtures rejected with precise errors |
| **2. Scene runtime + renderer adapter** | `runtime/player.*`, stager, renderer adapter (events/stills/video/readcheck/sheet), first theme `crt-amber`, 4–5 templates (title, terminal.typed, terminal.dialogue, chart.bars, timeline.list, picture.glyph) | A 20-s fixture project renders via Lemo `video.mjs`; stills match; readcheck passes |
| **3. Voice + timeline** | Voice providers (edge, kokoro, file), ASR adapter + normalisation, timeline service, SRT via `srt.py` | Fixture narration → timeline within tolerance; SRT valid |
| **4. Audio engine** | `reel_audio` (score presets, foley map, ducking, mix) on `sfx.py`/`sampler.py`; Node bridge | Mix balance and band-energy checks; −14 LUFS after `mux.sh` |
| **5. Orchestrator + QC + agent interface** | Stages, cache, lock, `prepare`/`run`/`status`, QC report, packaging, `AGENT.md` for Pi/Claude | `historia-ia` re-expressed as `project.json` + `scenes.json` and rebuilt with `reel run` without LLM |
| **6. VPS** | Dockerfile, headless config, job queue (file- or Redis-based), artefact retention | Same fixture renders identically in Docker on Linux |
| 7. Frontend (later, out of scope) | UI over the CLI/JSON API | — |

---

## 11. Open decisions for approval
1. Name and location: `reel-engine/` next to `lemo-opuscar/` (this proposal) — or a separate repository.
2. First theme/template family: CRT terminal (reuses proven `historia-ia` work) vs. a neutral explainer family.
3. Default voice provider: edge-tts (quality, online) vs. Kokoro (offline; best in English).
4. Whether to convert `historia-ia` as the reference project in phase 5 (recommended: it gives an end-to-end regression test).
