# Verification — 2026-11-21 — installed 0.5.0

## Final automated results

All shipped executable JavaScript is included. Thresholds: lines/branches/functions each >=95%, enforced with nonzero exit on failure. No production coverage exclusions.

- **160/160 tests passed**, zero failed/skipped.
- **Lines 100%, branches 97.34%, functions 100%.** Host branches 92.05%; Client/handoff/incremental/recovery branches 100%.
- **20/20 repeated stability batches passed**. Each includes 100 actual installed AgentLoop imports and subsequent stub-provider requests: **2000/2000 driver experiments passed**.
- This is 100% observed pass rate for the specified experiment, not a guarantee over every possible environment/fault.

[Raw coverage](coverage.txt) · [Repeated batches](stability.txt) · [Reproduction](../README.md#tests).

## Enumerated fault matrix (all tested)

1. Model timeout/internal abort/token cap/network errors/missing or invalid terminal finish/late stream data/empty or oversized output: optional reducer fails safely; recovery stores complete original strings and returns an explicitly bounded archive-backed handoff. The default button bypasses model reduction entirely.
2. User cancellation before/during reducer/archive/initialization/flush: never reports successful handoff. Initialization cancellation asks the actual target driver to stop and keeps its inbox.
3. Disk read/mkdir/write/verification failures, content-addressed collision/corrupt existing data and create race: no false success; identical existing archive reused; write failure reported.
4. Missing Host DSH_HOME: falls back to the local default user `.dsh` directory; invalid explicit paths rejected.
5. Source busy/changed/no history/no model, wrong command arguments: rejected before unsafe publication.
6. Create response loss/missing live target/busy target/cwd-set failure/flush failure: stable named retry or explicit failure; no automatic duplicate handoff message.
7. Committed target history missing/wrong role/source/content and driver error after admission: rejected.
8. Concurrent human message: restored to pending next-turn inbox rather than silently lost. Default model-free initialization does not dispatch a model.
9. Outer third-party context injector: explicit reject cannot be revived by a compliant injector that preserves reject decisions. Tested with installed AgentLoop.
10. Client malformed results/transport errors/navigation errors/same-tick duplicate clicks/source change/unmount/stale response: no unsafe or stale navigation.

Real filesystem tests use scoped temporary directories and remove them in finally; production archive files are intentional deliverables, not temporary test residue.

## Actual installation and GUI verification

The old install pointed to the untested root checkout's 0.4.0 implementation (55 seconds for the entire reducer and 4096 output tokens). Installed 0.5.0 now points to the tested worktree. No dependencies downloaded.

Actual installed verification found and corrected TWO bugs absent from the initial test environment:

- Host process lacks DSH_HOME even though Bash tool environment supplies it. Added default-home regression.
- Third-party pre-step injection replenished an empty admitted batch and launched a model. Replaced empty enter with explicit reject; added outer-injector test. The earlier failed verification created target `session-4af42228-4da5-4c2a-a00f-6ad745ee67fc`; it ran two read commands and ended. This was NOT counted as successful final verification.

Final successful source: `session-0233958e-5211-43af-9f3b-94553b19d876` (Pico 利用).
Final target: `session-f93b6d91-0d54-4edd-a6f0-39f4a4d131be`.

Verified its physical Zstandard archive contains:
- committed system placeholder and handoff user/message;
- closed turn with blocked initialization step;
- one explicit, closed initialization `step/start`/`step/end` pair around those messages;
- **no request/header, assistant/message or tool/call**;
- handoff payload **37,673 characters**;
- verified local full archive: prior checkpoint **12,212 characters**, uncovered delta **794,270 characters**.

Restart validation (2026-11-21, installed 0.5.0 + restart fix):

A later handoff target (`session-06cf373d-c5e1-43fd-ad01-460d18d2dbb1`) was unloadable after restart:
`stored session ... is corrupt: ... SessionFormatError: system/message does not match an open turn and step`.
Its stored log proved the cause: `turn/start`, `system/message`, `user/message`, `turn/end blocked` with **no `step/start`**. A rejecting `agent/pre-step` never opens a driver step, but the installed restart validator requires any `system/message` to sit inside an open turn **and** step, and requires `turn/end` to leave no open step.

Reproduced offline with the installed `restoreReleasedV4Artifact` + `KNOWN_SESSION_EVENT_TYPES` (the in-memory `Session` accepted the same events, so only a stored-log decode exposes it). That is the same validator the installed reopen path reaches: `JsonlSessionPersistence` builds its restore from `createSessionFormatCatalogWithChildren(...).createRestore(header, { recovery: 'recoverable', validation: 'transformed' })` and then calls `validateStoredEvents`. Fix: bracket the initialization messages in one explicit, closed `step/start`/`step/end` pair; added stored-log decode assertions to the real installed-driver contract test and the fake-driver runtime test. Committed as `20e58df`.

The already-corrupt artifact was repaired by inserting the missing open/close pair and renumbering every seq reference (`sourceEventSeqs`, `surfaceOp` ranges, `messageSeqs`, `headerSeq`, `shadowedSeqs`); original bytes preserved as `session.v4.jsonl.zstd.corrupt-backup`. The repaired log decodes byte-identically to the prepared file and passes `restoreReleasedV4Artifact`.

That first repair was still invisible to the running Host, and the Session disappeared from the list. Two physical-log requirements had been missed:

1. The installed reader (`readFirstZstdLine` → `assertZstdHeaderFrame`) requires the **first independently decodable frame to contain exactly the header line**. The first repair compressed the whole log as one frame, so the header frame contained every row and the directory was skipped. The log is now framed like the installed writer: header frame alone, event rows in a following frame.
2. Inserted events need the mandatory `time` field. `restoreReleasedV4Artifact` does not check it; the installed `decodeStoredLog` refuses `released v2 row N lacks required field time`. The inserted `step/start`/`step/end` now carry the surrounding event timestamps.

Verified with the installed `JsonlSessionPersistence` itself: `list()` includes the target again, and `open()` + `read()` decode all 1679 events with the handoff payload intact. Both broken generations are preserved as `session.v4.jsonl.zstd.corrupt-backup` and `session.v4.jsonl.zstd.frame-broken-backup`. The stored-log regression now reopens the driver's own events through the installed persistence, so a missing `time` or a non-independent header frame fails the suite.

GUI navigated to target. Expanded **收到执行请求 14:06** displays `# Previous Session Handoff`, prior summary and archive-backed excerpt. Page refresh retains the target and imported row. No actual subsequent user prompt was sent to the live target; subsequent-turn behavior is verified with installed real driver and stub provider only.

## Remaining limitations

- No global promise of “all possible exceptions” or summary semantic quality.
- Default large handoff is archive-backed, not a newly model-merged summary. The full incremental history is preserved on disk; only a marked recent excerpt is immediately in context.
- Crash-durable deduplication and atomic fsync publication are not implemented; idempotency is scoped to plugin lifetime. Partial/corrupt archive writes are detected, not auto-repaired.
- Arbitrary third-party hooks that deliberately override reject or have pre-gate side effects are not controllable by this plugin.
- Automatic compaction migration/suggestion and explicit source permission migration remain unimplemented.
