# Controlled production

Use the native engine throughout. This skill adds an authorization-scope check, not a new queue, renderer, or QC system.

| Native command | Role |
| --- | --- |
| `validate --json` | Structural evidence for the current project bytes. |
| `prepare --json` | Validate, synthesize narration, and stage; writes native state and a `prepare.lock.json`. No final render. |
| `status --json` | Inspect prepared state and stage freshness. A lock alone is not fresh preparation or human authorization. |
| `run --json` | Native render, audio, mux, QC, and finalize; requires fresh prepared stages. |
| `report --json` | Read the native final report and QC result; prefer it over a QC rerun. |
| `qc --json` | Rechecks an existing package and writes QC output; don't use without a package or request for a recheck. |
| `preview` | Stages and invokes rendering; not part of the acceptance checks here. |

## Ask, then apply once

From the trusted Reel checkout with its built `dist/`, use a physical fresh workspace under `build/director/`. Copy approved resources into it. Use an exact registered 2D template or a verified, ordered PNG inventory for `media.sequence`. Keep resources local to the project folder; don't pass a `.blend` to the agent.

```sh
node .claude/skills/reel-director/tools/production-control.mjs request prepare /physical/project/path 120000
node .claude/skills/reel-director/tools/production-control.mjs apply prepare /physical/project/path 120000 /physical/signed-decision.json
```

1. Show the project ID and path, revision digest, operation, width/height/fps, duration and source, wall-clock budget in ms, validation result and digest, and exact binding returned by `request`. Explain expected writes. Warnings are not approval. Ask explicitly for the operation and binding; approval of a storyboard, assets, or earlier revision is not relevant.
2. The human reviews and signs the exact `signingPayload` outside the agent with an Ed25519 private key they control. The decision file is `{ "payload": <signingPayload>, "signature": "<base64 detached signature>" }`. The signing bytes are UTF-8: `reel-director/human-decision/v1` + NUL + compact JSON with object keys sorted lexically (array order is retained). An administrator must separately pin the **public** key at `/etc/reel-director/approver.pem`; no environment or CLI key override is accepted. The adapter does not enroll keys or sign. An unsigned request or the `binding` digest alone is **not** authorization. Require approval for the exact `apply` invocation in the host, or let the human run it themselves.
3. `apply` verifies the signature and recomputes scope and predecessor under a project-wide exclusive lease before appending the start record and launching the native CLI. Each attempt consumes the exact signed decision once. No `--force`, direct native fallback, auto-retries, deletion of history, or alternate executor to work around a denial.
4. Explain actual `prepare` stages, elapsed time, measured narration timeline and stale state. For rendering, repeat `request` with `run`, a separate budget and separate explicit approval. It requires fresh native preparation and includes the measured timeline and native lock in scope. After an authorized `run`, present native output paths and QC status; do not report an MP4 without observed evidence.

### Playwright browser cache

When the installed Chromium is outside Playwright's default cache, set `PLAYWRIGHT_BROWSERS_PATH` to the absolute, existing cache directory in both `request` and the exact user-approved `apply` command. Use the cache for the Playwright version installed by Lemo, not a cache from a different browser revision. For `run`, the adapter requires this explicit cache and resolves the exact Playwright-pinned macOS ARM64 headless executable. The signed scope includes both the absolute cache and binary paths, binary SHA-256, Playwright version, and a digest of the effective child environment. It sets the executable internally and never inherits a caller-provided `PLAYWRIGHT_CHROME`. It does not install a browser. A changed environment invalidates a prior signature and does not reset an attempt.

### History and recovery

- An attributable closed native result with nonzero exit and a failed stage records `FAILED` with its reason. This permits a **new** signed decision referencing the prior attempt and result. Native success blocks the same revision and operation.
- An active lease, native lock, missing or contradictory result, timeout, or unconfirmed interruption blocks further execution. Cancellation reported by a closed native child requires the next signed decision to explicitly attest review of that cancellation result. Do not clear an active or unresolved record to retry.
- Before 3.1, the marker captured approval scope but no terminal result. Every legacy marker for the project remains unknown until separately reviewed. To reconcile one without launching production, an operator must independently verify the attributable exit and native result. They sign a `director.legacy-review/v1` payload with `decision: "review-terminal"`, the exact saved v1 marker as `scope`, a SHA-256 `evidenceDigest` of their review evidence, and `result: {state, code, reason}`. Run `production-control.mjs review-legacy <prepare|run> <physical-project-path> <signed-review-file>` only under separate authorization. It appends that attestation; it neither overwrites the old marker nor signs or grants a new launch. The evidence digest identifies the operator's evidence; a native report alone is not evidence of which legacy launch produced it.

History is append-only at the adapter boundary. This is not an OS sandbox, immutable external audit service, or protection from direct native CLI calls or someone with filesystem access that bypasses the adapter.

### Runtime limits

The budget is a launch watchdog (1,000–1,800,000 ms); on expiry it requests native cancellation and escalates signals after a short grace period. It is not a guarantee that every external process or side effect stopped. The scope binds project files, native validation, configuration/CLI identities and the indicated native preparation evidence; it does not freeze the trusted installed runtime or protect against concurrent writers or an operator bypassing the skill. Keep the workspace and engine stable from request through execution. No 2.1-A digest grants production permission.
