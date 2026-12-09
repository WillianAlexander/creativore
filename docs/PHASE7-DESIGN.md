# Phase 7 design — Local Render Agent

Status: increment 7.1 implemented and approved (contracts, CLI, Blender diagnostics, capability detection). Increment 7.2 (Local Coordinator and Job State Manager, section 8) is implemented. Increment 7.3 (Blender Execution Engine, section 9) is approved.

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

## 8. Increment 7.2 — Local Coordinator and Job State Manager (design approved, not implemented)

Scope: receive, validate, persist, list, inspect and cancel pending jobs; locks; idempotency; recovery. Nothing is rendered: `running`, `interrupted` and `succeeded` remain in the model for 7.3; 7.2 does not transition into or out of `running` or `interrupted`, and `recover` reports either state found on disk as "not handled in 7.2" without touching it.

### 8.1 Components

```
reel-agent CLI ─► Coordinator   submit · cancel · status · recover (use cases)
                    ├─► Job State Manager   per-job truth: state.json + events.jsonl
                    │     receive(manifest, { source, requestId? })
                    │     transition(jobId, to, { expectedRevision, actor, reason })
                    ├─► Queue Manager       queue.json, a derived index rebuilt from state files
                    └─► Store primitives    atomic write · RFC 8785 canonical JSON + sha256 · path guard · locks
```

`receive` and `transition` are the only ways in: a future remote source (cloud) calls the same two functions, so the Job State Manager is not replaced. Validation has two levels: **structural** (readable JSON, no duplicate keys, schema `reel.agentjob/v1`, safe `id`) rejects without creating anything, because the `id` cannot be trusted; **environment** (template available and unmodified, agent limits, allowed engine) runs in `validating` and a failure leaves the job in `failed` with its issues.

### 8.2 States and transitions

Terminal: `succeeded`, `failed`, `cancelled` — never reopened by an ordinary operation (`JOB_TERMINAL`). The table below is the only source of allowed transitions; anything else is `ILLEGAL_TRANSITION`. Every transition is a compare-and-set on `revision`.

| From | To | Actor | Guard | 7.2 |
|---|---|---|---|---|
| — | `queued` | receive | new id, structurally valid | yes |
| `queued` | `validating` | coordinator | sets `claim` (validator identity) | yes |
| `queued` | `cancelled` | cancel | — | yes |
| `validating` | `ready` / `failed` | coordinator | state still `validating` **and** revision unchanged since the claim | yes |
| `validating` | `cancelling` | cancel | does not wait for the validator | yes |
| `validating` | `queued` | recover | claim holder is dead (same host, process gone) | yes |
| `cancelling` | `cancelled` | coordinator (validator acknowledges) or recover (owner dead) | — | yes |
| `ready` | `cancelled` | cancel | — | yes |
| `ready` | `running` | executor | takes the execution lease | 7.3 |
| `running` | `succeeded` / `failed` / `interrupted` | executor | holds the lease | 7.3 |
| `running` | `cancelling` | cancel | lease untouched; the executor observes it | 7.3 |
| `running` | `interrupted` | recover | lease holder dead | 7.3/7.4 (execution lease required; not implemented in 7.2) |
| `interrupted` | `ready` / `failed` | resume / operator | — | 7.3 |

Cancelling an already `cancelled` job returns it unchanged (exit 0); cancelling another terminal job is `JOB_TERMINAL` (exit 1).

A validation claim is `{ kind: "validation", instanceId, pid, hostname, platform, processStart, at }`: a per-process UUID, PID, hostname, platform, Linux process start time or null, and the ISO timestamp recorded. It is required in `validating` and in `cancelling` reached from `validating`, and cleared when leaving those states. A missing or invalid claim in either state is a reported inconsistency, not evidence that its owner died. Recovery may return `validating → queued` or complete `cancelling → cancelled` only when the claim is positively classified dead.

**Cancellation during validation.** `submit` holds `coordinator.lock` only to create the job folder and releases it before validating. The validator never holds a lock while validating: (1) under `job.lock`, `queued → validating` records the claim and the new revision r, lock released; (2) validation runs unlocked; (3) under `job.lock` the coordinator re-reads the state: only if it is still `validating` at revision r does it write `ready` or `failed`; if it finds `cancelling` it writes `cancelling → cancelled`; anything else, it writes nothing and reports. A late validation therefore can never overwrite `cancelling` or `cancelled`, and `cancel` is recorded immediately.

### 8.3 Contracts (letters-only kinds, added to the registry)

| Id | File | Content |
|---|---|---|
| `reel.agentjobrecord/v1` | `job.json`, immutable | `id`, `receivedAt`, `source` (`local-cli` \| `remote`), `requestId` (nullable), `manifestSha256` (RFC 8785 canonical form), `manifest` — validated by `$ref` to `agent-job.schema.json`, so `reel.agentjob/v1` is not duplicated |
| `reel.agentjobstate/v1` | `state.json` | `id`, `state`, `revision` (integer ≥ 1), `createdAt`, `updatedAt`, `manifestSha256`, `lastEventSeq`, `lastEventHash`, `claim` (`{ kind: "validation", instanceId, pid, hostname, platform, processStart, at }` or null), `error` (`{ code, message, issues? }` or null) |
| `reel.agentjobevent/v1` | one line of `events.jsonl` | `seq` (= revision it produces), `at`, `op` (`received` \| `transition` \| `recovered`), `from`, `to`, `revision`, `actor` (`instanceId`, `pid`, `source`), `requestId`, `reason`, `prev` (sha256 of the previous line's bytes; first line: 64 zeros) |
| `reel.agentqueue/v1` | `coordinator/queue.json` | `generatedAt`, `entries` (`id`, `state`, `revision`, `receivedAt`), FIFO by `receivedAt` then `id`; never authoritative |
| `reel.agentlock/v1` | `coordinator/coordinator.lock`, `jobs/<id>/job.lock` | `kind` (`coordinator` \| `job`), `instanceId`, `pid`, `hostname`, `platform`, `createdAt`, `command`, `agentVersion`, `processStart` (Linux start time or null) |
| `reel.agentcoordinator/v1` | output of `coordinator status --json` | home, coordinator lock classification, job counts per state, queue freshness, integrity findings, pending recovery actions |

Invariants checked by `job status` and `recover`: `state.revision == state.lastEventSeq == seq of the last event`; `state.lastEventHash` equals the sha256 of that line; every event's `prev` matches the line before; `revision` increases by exactly 1 per event; `job.json` re-hashes to `manifestSha256`, which equals the state's.

### 8.4 Storage and writes

```
<home>/coordinator/{coordinator.lock, queue.json}
<home>/jobs/<id>/{job.json, state.json, events.jsonl, job.lock, logs/, work/, artifacts/}
<home>/jobs/.incoming-<instanceId>/     staging for a new job
```
- **New job:** written completely in `.incoming-<instanceId>/` and then the folder is renamed to `jobs/<id>`; if the target exists the idempotency rules apply. A half-created job never carries its final name.
- **Atomic file write:** temp `.<name>.<instanceId>.tmp` in the same folder, `fsync`, rename, `fsync` of the folder on Linux; bounded retries on Windows `EPERM`/`EBUSY`.
- **Each transition:** append the event (one `write` of one complete line + `fsync`), then write `state.json` atomically. The history is never behind the state.
- **Path guard:** `id` is a slug; `realpath(jobs/<id>)` must be inside `realpath(jobs)`; no symbolic link or junction under the home (`lstat` of every component before writing) → `PATH_UNSAFE`. Submitted manifests over 1 MiB are refused.
- **Canonical JSON:** RFC 8785 (JCS) implemented in `src/agent/store/canonical.ts` without dependencies: I-JSON input only (duplicate keys and lone surrogates rejected, checked on the raw text before parsing; a leading UTF-8 BOM is removed), object keys sorted by UTF-16 code units, strings and numbers serialised as ECMAScript `JSON.stringify` does (which is what RFC 8785 specifies: `1E30` → `1e+30`, `4.50` → `4.5`, `-0` → `0`), no whitespace, UTF-8 output. Non-finite numbers and integers outside ±2⁵³ are rejected. The sha256 is taken over those UTF-8 bytes, so the same manifest gives the same hash on Windows and Linux whatever its whitespace, key order, escapes (`"\u20ac"` = `"€"`) or line endings.

### 8.5 Locks and concurrency

| Lock | Protects | Held for | 7.2 |
|---|---|---|---|
| `coordinator.lock` | job creation (id uniqueness), queue index, recovery | one short operation | yes |
| `job.lock` | one job's `state.json` + `events.jsonl` | one read-modify-write (milliseconds) | yes |
| execution lease (`jobs/<id>/execution.lease`) | identity of the executor running the job | the whole render | **7.3** (designed below, not implemented) |

- Created with exclusive create (`wx`). Order is always coordinator → job; a command that needs the coordinator lock after touching a job releases `job.lock` first (e.g. `cancel` updates the queue afterwards, best effort), so no two locks are ever taken in the opposite order.
- Waiting: up to `coordinator.lockWaitMs` (default 5000, configurable), then `COORDINATOR_LOCKED` / `JOB_LOCKED` with the holder → **exit 3**.
- Configuration: `reel.agentconfig/v1` gains an optional `coordinator` object (`lockWaitMs` default 5000, `maxManifestBytes` default 1048576); it is optional with defaults, so every existing agent configuration stays valid.
- Classification: `held-live` (same host, process alive; on Linux a recorded start time must match, so a reused PID is not mistaken for the holder), `held-dead` (same host and `process.kill(pid, 0)` returns `ESRCH`, or a recorded Linux start time positively differs), `held-unknown` (other host or insufficient/invalid evidence). `EPERM` and successful process probes are not proof of death; on Linux with missing/unreadable start information, an extant PID is live. Any missing/invalid identity field is unknown. Never classify dead without positive evidence. **Age never makes a lock stale.** Ordinary commands never break a lock.
- `coordinator recover` breaks only locks it re-classifies as `held-dead` at that moment; a `held-unknown` lock needs `--break-lock <instanceId>` with the exact id. Breaking renames the lock to `<name>.broken-<instanceId>` (only one rename can win, so two recoveries cannot both take it) before a new lock is created.
- **Execution lease (7.3):** a separate file with the same identity fields plus the job revision it started from. The executor holds the lease for the whole render but takes `job.lock` only for each state write; `cancel` never waits for the lease — it writes `cancelling` under `job.lock`, and the executor checks the state between frames and stops. A lease whose holder is dead lets `recover` move `running → interrupted`.

**Consistent reads.** `job list` reads `state.json` files without locks (each is written atomically). `job status` reads optimistically: state (revision r) → `job.json` → `events.jsonl` → state again; if the revision changed it retries (up to 5 times, then once under a brief `job.lock`). A view is judged only when it is stable. If the events are exactly one complete valid event ahead of the state and `job.lock` is `held-live`, it is a write in progress (`consistent: false, reason: "write in progress"`), never `INTEGRITY_FAILED`.

### 8.6 Idempotency

| Case | Result |
|---|---|
| same `id`, same canonical manifest (any formatting) | the existing job, `outcome: "existing"`, exit 0, no event written |
| same `id`, different manifest | `JOB_ID_CONFLICT`, exit 1, nothing changed |
| new `id` | created and validated (`queued → validating → ready` or `failed`) |
| a request resent (same `--request-id`) | the same outcome as the first time |

An existing job is never replaced (folder rename + coordinator lock).

### 8.7 Recovery (`coordinator recover [--dry-run] [--break-lock <instanceId>]`)

Only repairs whose cause is certain are applied; everything else is reported and the files are preserved.

| Finding | Action |
|---|---|
| state behind: events contain exactly one more **complete, valid** event with `revision = state.revision + 1`, `prev = state.lastEventHash` and `from = state.state` | **reconcile**: write `state.json` from that event (no new event) |
| last line of `events.jsonl` incomplete (no newline and not a valid event) | copy the file to `events.jsonl.corrupt-<timestamp>`, truncate **only that line** |
| last line valid but missing its newline | append the newline |
| state ahead: revision greater than the last event, or no event for it | **`INTEGRITY_FAILED`**, report; no event is invented |
| chain broken before the last line (bad `prev`, seq gap, invalid line) | **`INTEGRITY_FAILED`**, files preserved |
| `job.json` does not re-hash to `manifestSha256` | **`INTEGRITY_FAILED`**, files preserved |
| `validating` with a dead claim holder | `validating → queued` (event `recovered`) |
| `cancelling` whose claim holder is dead (7.2) or whose execution lease holder is dead (7.3) | `cancelling → cancelled` (event `recovered`) |
| `validating` or `cancelling` without a valid validation claim | reported inconsistency; untouched (cause unknown) |
| `running` or `interrupted` found on disk | reported as **"not handled in 7.2"**; untouched |
| a claim or lock whose holder is `held-unknown` | reported; never modified automatically |
| leftover `.tmp` files and `.incoming-*` folders of dead instances | removed |
| `queue.json` missing, invalid or different from the scan | rebuilt from the state files |

`coordinator status` lists the same findings without changing anything.

### 8.8 CLI (all with `--json`)

`job submit <manifest> [--request-id <id>]`, `job list [--state <s>]`, `job status <id> [--events]`, `job cancel <id>`, `coordinator status`, `coordinator recover [--dry-run] [--break-lock <instanceId>]`. Exit codes: 0 success (including an existing identical job and cancelling a cancelled job), 1 rejected / conflict / failed validation / integrity, 2 usage or configuration, **3 lock busy, retry later**. Not in 7.2: `job run`, `job resume`, `artifacts verify`.

### 8.9 Tests (Windows and Linux)

Reception and both validation levels; idempotency (same manifest reformatted, conflict, resent request id); every legal and illegal transition of the table; terminal states not reopened; `REVISION_CONFLICT`; cancellation of `queued`, `ready` and `validating`, twice; **late validation**: a validator blocked in the middle while another process cancels — the job ends `cancelled` and the validator's write is refused (in-process with an injected slow validator, and across two real processes using a test harness under `tests/`); two real processes submitting the same id at once (one folder, `created` + `existing` or exit 3); live, dead and other-host locks, a very old live lock not treated as stale; consistent `job status` while another process writes (no `INTEGRITY_FAILED`); manifest tampering, broken chain, state ahead, state behind, torn last line, leftovers — each with the exact recovery outcome above and preserved files where required; queue rebuild; `..`, separators, symbolic links and junctions (junctions on Windows need no privilege); manifests over 1 MiB; **RFC 8785**: key ordering (including the RFC's non-ASCII key example), Unicode escapes vs literal characters, number forms (`1E30`, `4.50`, `-0`, `0.000001`, `1e-7`), duplicate keys and lone surrogates rejected, BOM and CRLF inputs, and fixed expected sha256 values asserted identically on Windows and Linux; CLI exit codes 0/1/2/3 and `--json` validated against its schema; reads write nothing. Regression: 7.1 tests, the agreed unit tests, and emitted JavaScript unchanged apart from the registry entries.

### 8.10 Commits

1. docs (this section, ADR-055). 2. contracts + registry entries + tests. 3. store primitives (atomic write, RFC 8785, path guard, locks) + tests incl. multi-process. 4. state machine + job store (record, state, event chain, transitions, idempotent create) + tests. 5. coordinator (submit with validation, cancel, queue index, status, recover) + concurrency and crash tests. 6. CLI + README + tests.

## 9. Increment 7.3 — Blender Execution Engine (approved)

Scope: run `ready` jobs with Blender headless, Cycles CPU only, through the pinned template `reference-orbit@1` (`experiments/phase6-blender/blender/scene.py`, unchanged); progress, logs, cancellation, timeouts, PNG validation, safe publication, recovery of interrupted executions and an explicit `job resume`. Not in 7.3: GPU or Eevee jobs (refused), MP4 (outside the agent), cloud, 7.4.

### 9.1 Execution lease vs job lock

| | `job.lock` | execution lease |
|---|---|---|
| File | `jobs/<id>/job.lock` | `jobs/<id>/execution.lease` (`reel.agentlease/v1`) |
| Meaning | one short read-modify-write of state + events | ownership of one execution while Blender works |
| Held for | milliseconds | the whole render |
| Needed by `cancel` | yes (briefly) | **no** |

Order, never assuming atomicity between the lease and `state.json`: (1) create the lease with `wx` (fails → another executor owns it, exit 3); (2) `ready → running` as a compare-and-set on the revision, recording `state.execution = { leaseId, executionId, attempt, startedAt }`; if the CAS fails, remove only our own lease; (3) after spawning Blender, rewrite our lease atomically to add the child; (4) on finishing, **write the terminal (or `interrupted`) state first, then remove the lease**. Every window between those writes is a state `recover` can classify (9.6).

### 9.2 Identity

Executor identity: instanceId, PID, hostname, platform, processStart, time. Each attempt has a unique `executionId`; each lease a `leaseId`. Blender receives the execution id as extra arguments (`--reel-execution <executionId>`, ignored by `scene.py`) and in its run-file name, so the marker is visible in its command line (`/proc/<pid>/cmdline`, CIM `CommandLine`). The child record holds PID, processStart (Linux `/proc` start time, Windows CIM `CreationDate`), hostname, marker and start time.

A child is **verified-live** only if it exists, its start time equals the recorded one and its command line contains the marker. A PID that exists with another start time is a reused PID: the original is gone and the new process is never touched. Missing or unreadable information → `unknown` → nothing is killed or changed. Only verified-live children are killed (Windows `taskkill /pid N /T /F`, POSIX process-group `SIGTERM` then `SIGKILL`).

**Windows limitation (documented, to be measured, not declared solved):** Blender is not inside a Job Object, so if the executor dies Blender keeps running; `taskkill /T` walks the tree from a live parent, so descendants of a process whose parent already disappeared are not reached through that parent. The 7.3 tests kill the executor for real on Windows and Linux and report what survives.

### 9.3 Backend gate

Before claiming, the executor requires fresh capabilities (fingerprint equal to the machine) with Cycles CPU verified, `ext.blender.engine = "cycles"`, `device = "cpu"` and the template sha unchanged. `verified-gpu` or Eevee → `BACKEND_UNSUPPORTED_BY_TEMPLATE`; a missing or stale verification → `BACKEND_UNAVAILABLE`. In both cases the job **stays `ready`** and the reason is reported (no transition). A failure during the render is `failed`; there is never a silent fallback.

### 9.4 Supervision

Run file `work/attempt-<n>/run-<executionId>.json` (profile, `ext` with `threads` from `executor.threads`, frames, `outDir`, executionId). Log to `logs/blender-<n>.log` (kept). For each `REEL_FRAME n` the executor validates the PNG (signature, IHDR size, IEND), appends `{ n, sha256, bytes }` to `frames.jsonl` and rewrites `progress.json` atomically (`reel.agentprogress/v1`: attempt, leaseId, currentFrame, totalFrames, completedFrames, lastFrameAt, updatedAt). Progress is informational: `state.json` and `events.jsonl` stay the only truth. Limits: global timeout = `limits.timeoutSec` → `RENDER_TIMEOUT`; no new frame for `executor.stallSec` (900 s) → `RENDER_STALLED`; output over `limits.maxOutputMb` → `OUTPUT_LIMIT`; Blender exit ≠ 0 → `RENDER_FAILED`; invalid frame → `FRAMES_INVALID`; all `failed`. RAM monitoring is off by default.

Cancellation: `cancel` writes `running → cancelling` under `job.lock`; the executor checks the state after every frame and every `executor.pollMs` (1000 ms), aborts the runner (tree kill), then writes `cancelling → cancelled` and removes its lease. Ctrl-C/SIGTERM on the executor stops Blender the same way and writes `running → interrupted`.

### 9.5 Publication

1. every expected frame validated and matching `frames.jsonl`; 2. write `work/attempt-<n>/artifacts.json`; 3. rename the attempt folder to `artifacts/.publish-<executionId>` (hidden, never a result); 4. rename it to `artifacts/result` only if `artifacts/result` does not exist (never overwritten; else `PUBLISH_CONFLICT`); 5. `running → succeeded` with `execution.artifactsSha256`; 6. remove the lease; 7. remove leftovers, keep `logs/`. A result counts as finished only if the job is `succeeded`, `artifacts/result/artifacts.json` (`reel.agentartifacts/v1`) is valid, its executionId equals the state's and every frame re-hashes. An interruption at any step leaves a state that `recover` turns into `interrupted` (never `succeeded`); `job resume` then lets the next run finish the publication after verifying it.

### 9.6 Recovery additions

| Lease / state | Executor | Child | Action |
|---|---|---|---|
| lease, state `running` (same leaseId) | live | — | untouched |
| | unknown | — | report |
| | dead | verified-live | kill tree, wait until gone (bounded), then `running → interrupted` |
| | dead | dead or none | `running → interrupted` |
| | dead | unknown | report, untouched |
| lease, state `cancelling` from running | dead | dead/none (after kill if verified-live) | `cancelling → cancelled` |
| lease, state terminal or `interrupted` | dead | dead/none | remove the lease (crash after the terminal write) |
| lease, state `ready` | dead | none | remove the lease (crash between lease and CAS) |
| state `running` without lease, or leaseId mismatch | — | — | `INTEGRITY_FAILED`, report |

### 9.7 Resume

`job resume <id>` is explicit and only accepts `interrupted`. It compares the last attempt's identity (`reel.agentattempt/v1`: manifest sha, template id/version/sha, Blender version/hash, backend, profile, ext) with the current one and re-validates every reusable frame (PNG + sha equal to its `frames.jsonl` line), then `interrupted → ready` with the plan in the event. The next `job run` starts attempt n+1 and copies only the verified frames of a compatible attempt (or finishes a complete `.publish-*`/`result` of the same identity without re-rendering). Incompatible identity → a fresh attempt; frames of different identities are never mixed. A missing or stale capability verification blocks the run as in 9.3.

### 9.8 Contracts and configuration (additive)

New: `reel.agentlease/v1`, `reel.agentprogress/v1`, `reel.agentattempt/v1`, `reel.agentartifacts/v1`. Optional additions: `state.execution`, event `execution` and `actor.source: "executor"`, config `executor { threads 0, stallSec 900, pollMs 1000, keepWorkOnSuccess false, monitorRam false }`. A state written by 7.3 is not readable by 7.2 code (accepted). Transitions enabled: `ready → running`, `running → succeeded | failed | interrupted` (executor), `running → cancelling` (cancel), `cancelling → cancelled` (executor, recover), `running → interrupted` (recover), `interrupted → ready | failed` (resume), `interrupted → cancelled` (cancel).

### 9.9 Process Runner change

One additive option, `onSpawn(pid)`, called once right after a successful spawn. Verified by a differential test of the existing runner behaviour.

### 9.10 CLI

`job run [--once] [<id>]`, `job resume <id>`, `artifacts verify <id>`, `job status` with progress; exit 0 succeeded, 1 failed / cancelled / not runnable / integrity, 2 usage, 3 lease or lock held.

## 10. Tests

- Deterministic unit tests on both OS: parsers with recorded outputs (CIM JSON with one and several GPUs, `nvidia-smi` CSV, fake `/sys` trees, cgroup with and without limits), backend classification from recorded probe output (including "GPU detected, not verified"), Blender lookup order, configuration layering, home directory rules.
- Contracts: a valid manifest; one test per security rule; validation writes nothing.
- CLI: exit codes 0/1/2; `--json` validated against its schema.
- Real: `doctor --verify` with the `.tools/` Blender on both OS must verify Cycles CPU; skipped when Blender is missing.
- Regression: phase 0–5 unit tests and a comparison of the emitted JavaScript for `src/` and `tests/`.

## 11. Risks

- 7.2: `wx`, rename and `fsync` on NTFS seen from WSL (`/mnt/d`) behave differently from ext4 (tested explicitly); antivirus or indexer locks on Windows renames (bounded retries); a home on a network share is unsupported for locking; Windows has no cheap process start time, so pid reuse remains a small risk there; a renamed host makes its own locks `held-unknown`; event lines stay under 4 KB and are written with one call.
- Security: manifest injection (closed schema, template allow-list), directory escape (slug ids; `realpath` checks in 7.2), resource exhaustion (agent limits), orphan Blender processes on cancel (runner tree kill). Scripts using `bpy` that are distributed may fall under Blender's GPL: check the repository licence before distribution.
- Technical: `os` ignores cgroup limits; a GPU probe can hang a driver (per-backend timeout); WSL shows the GPU as `dxg`; PowerShell adds about 1 s; the probe runs on Blender's Python 3.11; a full verification takes several seconds per backend.
