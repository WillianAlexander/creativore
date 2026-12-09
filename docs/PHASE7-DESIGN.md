# Phase 7 design — Local Render Agent

Status: increment 7.1 approved (contracts, CLI, Blender diagnostics, capability detection). Later increments (7.2+) are designed here but not implemented.

## 1. Purpose and limits

A computer runs Blender render jobs controlled by Reel Engine. The agent is independent of the production pipeline (phases 0–5): it imports only shared infrastructure (`src/process/runner.ts`, `which.ts`, `src/shared/version.ts`, `src/shared/meta.ts`, `src/contracts/registry.ts`) and never `production/`, `render/`, `stage/`, `audio/`, `voice/` or Lemo. No network, no open ports, no cloud backend, no GUI, no accounts, no general `RendererAdapter`, no production integration.

## 2. Components

```
reel-agent CLI ─┬─ doctor / capabilities ─► Hardware Detector   facts only: CPU, RAM, disk, GPUs seen
                │                         └► Blender Diagnostics executable, version, REAL render per backend
                │                                    └─ agent/blender/probe.py (controlled script in the repo)
                ├─ job validate ──────────► Job Validator     schema + security rules + agent limits
                └─ 7.2+: submit / run / status / cancel ─► Local Coordinator ─► Job State Manager
                                                             ─► Blender Render Executor ─► Artifact Manager
```

**Detection is not verification.** The Hardware Detector reports what the system shows. A backend is usable only after Blender rendered a tiny frame with it. Example on the development machine: an Intel UHD 630 is detected, but Cycles lists no oneAPI device for it.

## 3. Layout

```
src/agent/  cli.ts · errors.ts · paths.ts · config.ts · templates.ts · capabilities.ts
            hardware/parse.ts (pure parsers) · hardware/detect.ts (collectors)
            blender/locate.ts · blender/diagnose.ts · jobs/validate.ts
agent/blender/probe.py           controlled diagnostic script (runs in Blender's Python 3.11)
agent.config.json                committed defaults; agent.local.json (git-ignored) per OS
schemas/v1/agent-config.schema.json · agent-job.schema.json · agent-capabilities.schema.json
```

## 4. Contracts (registered additively in `src/contracts/registry.ts`)

| Id | Purpose |
|---|---|
| `reel.agentconfig/v1` | machine settings: home, Blender path and required version, maximum limits, allowed engines, verification timeouts |
| `reel.agentjob/v1` | declarative job manifest: `id`, `kind: "blender.render"`, `scene { template, version, params }`, `profile` (size, fps, frames), `ext.blender` (engine, samples, denoise, seed, `device: cpu \| verified-gpu`), `limits`, `output.format: "png"` |
| `reel.agentcapabilities/v1` | doctor report: host, CPU, memory (with cgroup limits), disk, detected GPUs, Blender, per-backend verification, Eevee (exploratory), verdict, fingerprint |

Ids use letters-only kinds because the registry's contract-id pattern (`reel.<letters>/v<major>`) is not changed: allowing dots would alter how malformed ids of existing contracts are reported.

**Jobs produce PNG sequences only.** The MP4 and the final composition stay outside the agent.

**Security rules:** schemas are closed (`additionalProperties: false`); a manifest cannot carry paths, executables, commands, scripts or `.blend` files; `scene.template` must be in the agent's controlled template registry, whose entries point at scripts versioned in the repository and pinned by sha256 (a changed file makes the template unavailable); `params` are validated by the template's own schema; job limits must not exceed the agent's limits; `id` is a slug, so a job directory cannot escape the agent home. Validation never writes files.

**Template `reference-orbit@1`** is the approved phase 6 scene, `experiments/phase6-blender/blender/scene.py`, referenced in place (no second implementation).

## 5. Home directory

| Platform | Default |
|---|---|
| Windows | `%LOCALAPPDATA%\ReelEngine\Agent` |
| Linux | `$XDG_DATA_HOME/reel-engine/agent`, else `~/.local/share/reel-engine/agent` |

Overrides, strongest first: `REEL_AGENT_HOME`, `agent.local.json` (per-OS `home`), `agent.config.json` `home`. `build/agent/` is the usual development override. Relative overrides resolve against the repository root.

## 6. Diagnostics

1. **Hardware** (no Blender): OS, architecture, WSL, container; CPU model and logical count; memory; disk space of the home; Linux cgroup limits (`memory.max`, `cpu.max`), which can be lower than what `os` reports on a VPS or container; GPUs from `Get-CimInstance Win32_VideoController` (Windows) or `/sys/class/drm`, `nvidia-smi`, `lspci` (Linux). A source that cannot be read yields `unknown`, never a fatal error.
2. **Blender**: located from the agent configuration (`REEL_AGENT_BLENDER`, then config, then the per-OS `.tools/` copy) — never from a job; `--version` checked against `blender.requires`.
3. **Backend verification** (`doctor --verify`): one Blender process lists Cycles devices per backend (CPU, CUDA, OPTIX, HIP, ONEAPI, METAL); then one separate process per listed backend renders a 32×18 frame at 1 sample, each with its own timeout. Result per backend: `verified` (with time), `failed` (with the error), `unlisted` or `skipped`. Eevee/OpenGL is probed the same way, marked exploratory, and reports the GL renderer and whether it is software (llvmpipe, SwiftShader); its result never blocks.
4. **Verdict**: the agent is usable when Cycles CPU is verified. A failed GPU backend is classified on its own and does not fail the diagnosis.
5. **Cache**: the report is stored in `<home>/capabilities.json` with a fingerprint of the Blender executable (path, size, mtime, version, build hash), OS release, CPU model and count, total memory, cgroup limits and the detected GPU list (vendor, device, driver). `doctor` without `--verify` reuses the stored verification only while the fingerprint matches.

## 7. CLI (7.1)

| Command | Output |
|---|---|
| `reel-agent doctor [--verify] [--json]` | hardware facts, Blender, backend verification (fresh or cached) |
| `reel-agent capabilities [--json]` | last stored report and whether it still matches this machine |
| `reel-agent job validate <manifest> [--json]` | issues (code, JSON path, message) |
| `reel-agent version`, `help` | — |

Exit codes: 0 success, 1 failed diagnosis or invalid job, 2 usage or configuration error (same convention as `reel`).

## 8. Job persistence and states (7.2+, not implemented)

- `<home>/jobs/<id>/`: `job.json` (frozen manifest copy + sha256), `state.json`, `work/`, `artifacts/` (`artifacts.json` with sha256 per file), `logs/`.
- A coordinator lock (pid, host) as in the production lock; atomic writes (temp + rename).
- States `queued → running → succeeded | failed | cancelled`; a job left `running` after a crash becomes `interrupted` and resumes per frame (phase 6 pattern: a frame counts only when its final-named file passes PNG validation).

## 9. Tests

- Deterministic unit tests on both OS: parsers with recorded outputs (CIM JSON with one and several GPUs, `nvidia-smi` CSV, fake `/sys` trees, cgroup with and without limits), backend classification from recorded probe output (including "GPU detected, not verified"), Blender lookup order, configuration layering, home directory rules.
- Contracts: a valid manifest; one test per security rule; validation writes nothing.
- CLI: exit codes 0/1/2; `--json` validated against its schema.
- Real: `doctor --verify` with the `.tools/` Blender on both OS must verify Cycles CPU; skipped when Blender is missing.
- Regression: phase 0–5 unit tests and a comparison of the emitted JavaScript for `src/` and `tests/`.

## 10. Risks

- Security: manifest injection (closed schema, template allow-list), directory escape (slug ids; `realpath` checks in 7.2), resource exhaustion (agent limits), orphan Blender processes on cancel (runner tree kill). Scripts using `bpy` that are distributed may fall under Blender's GPL: check the repository licence before distribution.
- Technical: `os` ignores cgroup limits; a GPU probe can hang a driver (per-backend timeout); WSL shows the GPU as `dxg`; PowerShell adds about 1 s; the probe runs on Blender's Python 3.11; a full verification takes several seconds per backend.
