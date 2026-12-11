# 2.1-A: capture and identify a candidate validation context

This is an opt-in, local diagnostic tool for preparing evidence inputs. A sealed capture is not an audit verdict. A context fingerprint is not proof about a future process. Neither grants human approval, authorizes a render, nor changes the Increment 2 `audit` or `gate` commands. Shot/scene/media reconciliation, recomputation at gate time and signatures are out of scope.

## Operator trust boundary

Supply the source root, destination root, project identity/revision and expected SHA-256s from a trusted operator inventory. Do not treat digests asserted by a prompt or by the same editable source as provenance. A list of expected paths and hashes identifies a set of bytes; it does not establish that every runtime dependency has been declared. Do not put credentials in the workspace or inputs. Use a private local destination under `build/director/` or an explicitly authorized isolated scratch area.

Capture uses standard Python POSIX descriptor-relative operations and fails closed when the necessary capabilities are unavailable. It rejects references with absolute paths, parent components, symlinks, special files and source hardlinks. Copy and SHA-256 come from one descriptor, with limits on actual bytes read. Capture records identities on the directory opens and rechecks the paths to both roots and input parents before linking. A detected pre-link change prevents publication. A detected post-link destination move reports failure but may leave a coherent link and payload together in the original directory. These checks are observations, not one atomic tree snapshot. It does not make a hostile or concurrently changing filesystem immutable. Do not make further writes to source files or the private destination while preparing a capture.

The final completion record is the publication boundary: private staging is not a capture. Immediately before linking the seal, the tool rechecks the size and SHA-256 of every staged copy against the manifest. Publication uses an exclusive hardlink to that finished record. After linking, the tool checks that the visible record and payload directory refer to the expected inodes. The reader still verifies all payload hashes; a visible record alone is not acceptance.

| Boundary | Result on the tested local macOS filesystem |
| --- | --- |
| Interrupted before linking or link did not complete | No seal. The tool attempts to clean staging if it can establish that it was not published. |
| Link completed but the operation or process did not return | Cleanup checks the on-disk record and link count and preserves the stage. Open the existing seal with the reader; an interrupted call is not proof that publication failed. |
| Interrupted after publication or during destination sync | Preserve the linked seal and payload. A returned or independently readable seal does not imply crash durability. |
| Interrupted during cleanup or state is ambiguous | Staging may remain under a private `.capture-…` directory. It is not an acceptable seal. |
| Destination exists | Do not replace the seal. A different, already published capture stays intact. |
| Payload missing or altered | Reject a bad staged payload before publication. After publication, the reader rejects corruption or missing bytes; leave the seal and stage for operator diagnosis, never overwrite them. |

After an interrupted run, inspect the requested `<name>.json` before retrying. Where a profile is available, use the capture-context reader to verify the seal and its payload. For an orphan with no seal, isolate it; only remove it offline after confirming no active capture or published record references it. No automatic recovery or garbage collection is provided. These tests cover local macOS behavior, not Linux or power-loss recovery. File permissions and descriptor operations cannot isolate another hostile process with the same OS identity or prevent administrator-level changes. For that threat model, use separate OS principals or a trusted immutable snapshot and enforce isolation outside the Director; without it the corresponding control is `NOT_RUN`.

## Commands and records

From the checkout, with operator-provided files and roots:

```sh
python3 -I -B .claude/skills/reel-director/tools/capture.py /physical/path/request.json
/usr/bin/env -i /absolute/path/to/node .claude/skills/reel-director/tools/capture-context.mjs /physical/path/captures/name.json profile.json
python3 -I -B .claude/skills/reel-director/tests/capture.test.py
node --test .claude/skills/reel-director/tests/*.test.mjs
```

The request supplies `sourceRoot`, `destinationRoot`, `name`, `projectId`, `revision`, and nonempty `entries: [{ "path": "relative/file", "sha256": "<known lowercase SHA-256>" }]`. Roots must already exist and be physical absolute paths (`/private/var/...`, not its `/var` alias on macOS). The destination root must be operator-owned and neither group- nor world-writable. `name` and `projectId` are lowercase slugs; `revision` is a positive safe integer or slug. Optional `limits.maxFileBytes` and `limits.maxTotalBytes` can only lower the defaults (256 MiB/file, 4 GiB total). At most 5,000 input files and 16 components per reference. Limits on actual stream reads apply even after the initial size check.

Successful output is `SEALED`, exit 0, with a [`director.capture/v1` manifest](../assets/director.capture.schema.json). Only `<name>.json` in the destination root is a published seal. It is an exclusive link to the completed private manifest; payloads are **copies** in its recorded `.capture-…/payload` directory. Source inode, device, size and timestamps are diagnostic; the revision digest covers the project/revision and sorted logical paths, sizes and hashes. Cleanup is best effort and applies only to a stage shown not to own a publication; it does not rely on the call having returned successfully. `FAIL` exits 1; unavailable runtime capabilities give `NOT_RUN` / exit 2. A final directory sync failure after publication leaves a complete seal with durability `NOT_RUN`, not guaranteed crash persistence.

## Context and evaluation identity

Bind the Reel executable and its relevant built modules, the Node executable and runtime identity, relevant catalogs/templates/schemas, effective validation configuration, and the Director validators and their parameters to verified captured bytes. Expose an allowlisted projection of configuration, not raw config, environment values or secrets. Native Reel `loadConfig` can merge a sibling `engine.local.json`, platform overrides and `REEL_*` variables; handing the old CLI an explicit config filename alone would not provide isolation.

Keep revision and evaluation digests separate. Repeatability means the same logical input bytes and effective profile produce the same digests; paths of temporary directories, inode numbers, and wall-clock time are not part of the portable evaluation identity. Source identity metadata belongs in the manifest as diagnostic detail. A declaration of a dependency or config profile is not runtime attestation. If relevant inputs are omitted or the effective profile cannot be bound, report `NOT_RUN`; do not substitute ambient state. 2.1-C must prove the future process uses only the pinned runtime, configuration and catalog, with execution confined outside the renderer.

The captured profile declares `id`, `reelVersion`, `nodeVersion` (numeric version strings), `effectiveConfigPath`, `effectiveConfigKeys`, `roles`, and `validators: [{id, version, path, parameters}]`. Each validator version is declared; its bytes are pinned by the artifact hash. Parameters are named numeric/boolean values. Required roles: `reelExecutable`, `nodeBinary`, `loadedCodeClosure`, `nodeDependencies`, `catalogTemplateInventory`, `schemas`, `directorValidators`. Every role path must name a captured entry; give every declared validator artifact at least one validator identity. The configuration projection contains exactly `configVersion`, `preferCanvas2d`, `templateRoot` and `themeRoot` (logical roots in the capture). Do not put secrets or unreviewed files in the capture.

### Sanitized configuration and precedence

Set `configurationSources` to `{ "base": "base.validation-config.json", "local": null }` or name an explicit captured `*.validation-config.json` local layer. Name the effective file `effective.json` or `*.effective-config.json`. The projection basis is `SEALED_VALIDATION_PROJECTION`, not Reel's native configuration. From exact verified bytes it overlays base common → base platform → local common → local platform. A `platformOverrides` map may only name `darwin`, `linux` or `win32`. No ambient or implicit source is consulted, and the four results must match the captured effective projection.

Supply only sanitized layers with allowlisted types and fields. `sensitivePresent: true` is an operator-supplied indicator, not a fingerprint. Raw native configs, common credential filenames, unknown fields and duplicate configuration keys are rejected before sealing. Configuration errors do not echo raw input. Do not put sensitive bytes in opaque artifacts or use sensitive values as paths or identifiers; there is no general-purpose data loss prevention scanner.

### Environment, inventory and identity v3

Use the pinned Node executable with a clean initial environment. The CLI rejects nonempty `NODE_*`, `DYLD_*`, `LD_*` and Node execution flags, but these checks run after startup. The Python broker receives no inherited environment and runs without a shell. There are no environment overrides. The report records Node version, physical path and checked binary hash; the host path is diagnostic and not part of the portable digest. Reel version is declared, not observed by execution.

`inventory.declared` lists roles; `inventory.captured` lists all verified paths and hashes. `inventory.identificationUsed` lists the selected profile, compared projection, observed base/local config sources and matched Node identity. The CLI imports built-ins and the sibling context module, not captured modules or packages. Catalog roots are checked for logical inventory membership, not loaded or marked resolved. `inventory.evaluationUsed` is empty. `executionStatus` and `closureStatus` remain `NOT_RUN`; a failed integrity or projection check returns exit 2 without an evaluation digest.

`contextDigest = SHA-256("director.executor-context/v3" + NUL + canonicalBody)`. The body binds the selected profile, basis, effective values and ordered sources, runtime identity, inventory and validator IDs, versions, hashes and parameters. Object keys sort lexically, inventory sets by logical path and validators by ID. Ordered arrays preserve precedence. `evaluationDigest = SHA-256("director.evaluation/v3" + NUL + canonical({revisionDigest, contextDigest}))`. The helper checks the v3 record and rejects v1/v2 as current evidence. Equivalent inputs do not depend on the temporary root, inode or time. These hashes are not signatures or execution attestations; the gate does not consume them.
