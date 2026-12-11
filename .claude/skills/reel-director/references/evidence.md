# Increment 2: audit a local Director revision

The audit tools are separate from Reel Engine production. They never run preview, Blender, the render agent, voice or produce, and they never grant human approval. Run from the repository root with the already-built Reel CLI. These are tools for a trusted local operator, not a sandbox or API.

## Inputs and commands

A workspace contains `plan.json` (`director.plan/v1` unchanged), `project/{project.json,scenes.json,…}`, and `audit-plan.json`. Move or copy already-authorized evidence into the audit workspace only when authorized. Pass workspace-relative paths in the audit plan. No symlinks, traversal, special files or absolute input paths. Bounds: 5,000 filesystem entries, 16 directory levels, 64 MiB per input file, 4 GiB aggregate, 8 MiB per input JSON, 32 MiB per gate report. Do not aim the audit at mutable or untrusted concurrent storage.

```json
{
  "contract": "director.audit-plan/v1",
  "planSha256": "<actual SHA-256 of plan.json bytes>",
  "required": ["structure", "png"],
  "checks": { "png": { "directory": "project/assets/frames", "inventory": "inventory.json" } },
  "allowedRepeats": [{ "fromFrame": 20, "toFrame": 24, "reason": "Approved end-card hold" }]
}
```

`audit-plan.json` is the explicit validation part of the plan. It binds the creative plan by hash rather than adding a breaking field to `director.plan/v1`. Hold ranges are inclusive, sorted, disjoint, and within the inventory; a repeated pair is allowed only if both frame numbers are inside the same interval. Do not add an allowance after a failure without human review and a new revision. `required` includes `structure`. Optional checks can be declared inapplicable with `notApplicable: { "geometry": "No 3D content" }`; never mark a required check inapplicable.

```sh
D=.claude/skills/reel-director/tools/director-audit.mjs
node "$D" audit /absolute/workspace
node "$D" gate /absolute/workspace report.json
node "$D" preview-plan /absolute/workspace preview-request.json
node --test .claude/skills/reel-director/tests/*.test.mjs
```

`audit` emits a bundle on stdout, including native structural results via `reel validate --json`. Save stdout to a **new** report file if authorized, outside `project/` and the audited frame directory. `gate` re-evaluates that report against the current workspace. Exit 0 means the requested technical operation did not fail (preview may intentionally be `NOT_RUN`); exit 1 means a technical gate or preflight failed; exit 2 means usage/input/evidence error, with the error on stderr. The tools do not write project or evidence files themselves.

Each record follows `director.evidence/v1`: project/revision/digest, validator ID/version, status, findings, measurements, coverage and hashed artifact references. `native-evidence` points to a supplied native report; it does not duplicate the native schema. The digest covers the sorted set of paths and hashes of the plan, audit plan, native project tree and declared input artifacts. Missing/stale evidence is `NOT_RUN`; a required gate must be `PASS`, and any observed `FAIL` blocks. `humanApproval: REQUIRED` is independent of technical status. These are unsigned local records: they do not authenticate the author of a supplied probe, report or geometry measurement. Rerun `audit` if provenance is in doubt; do not accept user/model-authored evidence as trusted solely because it parses.

## Validator inputs, thresholds and coverage

| Gate | Inputs and thresholds | Coverage and limits |
| --- | --- | --- |
| `structure` | Native `reel validate --json` on `project/`, with a fixed argv, 12 s timeout and 1 MiB output cap. | Structural native result only; no timing, aesthetics or render. |
| `png` | `inventory.json`: `{firstFrame,lastFrame,width,height,frames:[{n,file,sha256}]}`. Ordered contiguous numbers, unique PNG basenames, directory membership, exact geometry and SHA-256, bounded PNG validation, identical consecutive decoded pixels outside a declared hold. | All declared frames up to 5,000 frames / 300M aggregate decoded pixels; only non-interlaced 8-bit RGB/RGBA. No visual judgments. |
| `visual` | Declare `checks.visual` with the same PNG input and `subjectBoxes` as a JSON file if available. `{ "1": [xmin,ymin,xmax,ymax] }` in normalized image coordinates, one box per frame. Black: all luma ≤2/255; nearly empty: luma SD <0.012; exposure: mean <0.10 or >0.90; clipping proxy: >20% at ≤2/255 or ≥250/255; crop: bounds outside image (less than 2% margin is informational); adjacent change >0.38, near freeze ≤0.001. | Full-frame luma with black-matte alpha; sampled-grid adjacent differences. Luma proxies are not color-managed. Missing subject boxes → framing `NOT_RUN`; no auto detection, quality score or historical claim. Near-empty, exposure, clipping, large changes and near-freezes are review cues, not automatic aesthetic failures. |
| `temporal` | `checks.temporal: {probe, nativeQc?}` for already-existing FFprobe JSON and optional native QC JSON. Need observed frame count and exact `duration_ts × time_base`; compare rational target `frames/fps`, actual video and audio streams, observed count and average FPS when available. | No media changes, packet-timestamp continuity certification, or PASS from decimal duration alone. Orbit synthetic regression uses 240/24 target, 260/24 video and 520800/48000 AAC; QC green does not suppress the FAIL. |
| `geometry` | `checks.geometry: {fixture}`. Offline JSON `samples` with ordered `{frame,objects,contacts,camera}`. `checkedPairs` supplies object IDs with `min/max` bounds; `expectedContacts` lists `{object,surface}` with each frame's signed `clearance` in metres; `trackedObjects` and `checkCamera` opt into sampled position deltas. Default configurable tolerances: 0.025 m contact, 0.60 m/frame object and 0.12 m/frame camera. | 1,000 samples max, AABB positive-volume overlap is broad phase only, sampled position is not camera orientation or collision proof. Missing requested data → `NOT_RUN` absent an observed FAIL. No `.blend`, external script, Blender or renderer. |

## Preview preflight — no execution path

`preview-request.json` contains `{ "revisionDigest": "<audit revision digest>", "times": [0, 1], "timeoutMs": 30000, "output": "build/director/previews/sample-r1" }`. Limits: the actual native project/plan must be at most 640×360; choose 1–6 unique increasing times inside the **planned** span; budget 1–120,000 ms; require the current revision and a fresh directory strictly under the real `build/director/previews/` parent. A valid request still yields `NOT_RUN`, `executed: false`, and requires a separate human decision.

Reuse `reel preview` only in a later explicitly authorized run. The native CLI has no resolution override for these stills; `--out` redirects stills only, not the stage. The future caller must verify a fresh isolated stage/build path via trusted config, make destination checks at execution time, use a process-tree deadline, reject timing drift and forbidden subprocesses, and bound additional events/readability work done by the native command. If those conditions cannot be established without touching protected code, do not launch it. Offline preflight is not evidence of runtime confinement.
