# Verification — 2026-11-18

## Scope and results

Tested candidate branch: `handoff-contract-tests`; DSH `0.2.2-rc.3`, bundled Electron Node `v24.21.0`.

98 tests passed, zero failed, zero skipped. Coverage gates require all three totals ≥95% and exit nonzero otherwise.

| Production file | Lines | Branches | Functions |
| --- | ---: | ---: | ---: |
| `client.js` | 100% | 100% | 100% |
| `index.js` | 100% | 97.33% | 100% |
| `lib/handoff.js` | 100% | 100% | 100% |
| `lib/incremental.js` | 100% | 100% | 100% |
| **Total** | **100%** | **99.00%** | **100%** |

The include list covers every shipped executable JavaScript source, not selected helper functions. No production coverage-ignore directives were added. Unused legacy snapshot scanning and rendering utilities were removed rather than retained as misleading alternate paths.

Full output: [coverage.txt](coverage.txt). Reproduction command: [README](../README.md#tests).

## Regression coverage

- Worktree mismatch: creation uses workspace identity; effective cwd is changed separately. Optional services, unmatched workspace and missing preset are exercised.
- Blank target: tests execute **the installed `AgentLoop`, `AgentRegistry`, `SessionStore` and `SessionProjectionRegistry`**, not a reimplementation. Imported content becomes a committed user-role message in real completed turn 1; no step, provider preparation, or stream occurs during initialization.
- Blank list projection: the exact installed pure `applySessionListMetadata` function is loaded from shipped source (type annotations stripped), and folds the real recorded events to `blank:false`.
- Following user input: the real driver executes turn 2 with a stub provider. Both in-history-system and head-only capabilities are tested. In-history routes append the normal prompt after the import; head-only routes replace the empty head. Assertions check exact message order, content and event operations. No real provider is contacted.
- Restoring a Session reconstructs the same model-visible history via real DSH Session APIs. This is logical event restore, not a test of physical Zstandard codec or fsync/crash recovery.
- 900,000-character increment: stream stub verifies each new chunk is consumed exactly once, request size ≤40,000 characters, previous checkpoint is reused, and no tool schemas or full old log are passed.
- Stream protocol: text delta/block-end ordering, reasoning exclusion, output cap, empty output, provider errors, invalid/missing/duplicate finish, cancellation and fresh per-call/global deadlines.
- Failure paths: source drift/busy, create response loss with stable target identity, absent/busy target, cwd error, failed admission, flush failure with same message on retry, exact history corruption, pre/mid-flight cancellation.
- Client: actual classic-script module executed in `vm` with a minimal React hook scheduler; registration/disposal, error rendering, malformed responses, same-tick duplicate clicks, navigation/unmount races and retry behavior are asserted. This is not a browser/React renderer integration test.

## Bugs caught during this work

The original baseline was lines 89.29%, branches 63.64%; it did not include Client code. The previous 7/11 passing tests missed real API behavior.

The real-driver work also caught a directory-change regression: `workingDirectory.set` can queue a next-step notice, and the driver combines it with the waking handoff. A gate expecting exactly one message rejected valid worktree initialization. The fixed gate preserves non-human context in its original order, rejects unrelated human input, and the two real-driver route tests include the queued directory notice.

The real-driver test also disproved an initial assumption that every route replaces the empty system head on its first normal request: in-history capable routes legitimately append the prompt. The final assertions follow installed behavior and check both route capabilities instead of weakening to “request exists.”

## Explicitly not claimed

- No installation of this candidate into the user's live profile, and no new GUI or real-model verification after the request to stop live changes.
- No proof of semantic summary quality from mock outputs.
- No crash-durable idempotency; retries are deduplicated within one plugin lifetime only.
- No automatic compaction migration, explicit permission inheritance, or guaranteed absence of third-party initialization-hook effects.
- Earlier 0.4.0 code in the installed source checkout remains separate from this candidate. Do not interpret this report as validation of that installed code.
