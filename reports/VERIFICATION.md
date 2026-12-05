# Verification — 2026-12-06 — v0.6.0

## Automated Contract & Coverage Results

All shipped executable JavaScript (`index.js`, `client.js`, `lib/handoff.js`, `lib/incremental.js`, `lib/recovery.js`) is included with zero coverage exclusions and enforced `>=95%` gates on lines, branches, and functions:

- **175 / 175 tests passed**, `0` failed, `0` skipped.
- **Lines: 100.00% | Branches: 97.56% | Functions: 100.00%** (`client.js` 100% branches, `lib/recovery.js` 100% branches, `lib/incremental.js` 98.53% branches, `index.js` 95.20% branches, `lib/handoff.js` 94.34% branches).
- **Real Installed Runtime Contracts (`tests/driver-contract.test.mjs`)**: Verified directly against the packaged DeepSeek Harness Electron runtime (`@deepseek-ai/dsh-agent-loop`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-session-format-v3-to-v4`, and `@deepseek-ai/dsh-session-persistence-jsonl`), including 100-iteration driver import/continuation stability and multi-hop v4 envelope unwrapping across Zstandard stored-log reopen.

See [raw coverage output](coverage.txt).

## Verified Capabilities & Fault Matrix

1. **Zero-LLM Model-Free Handoff (`/handoff`, `/handoff raw`)**: Small untrimmed histories (`<= 48,000` chars) transfer inline with zero model calls and zero disk writes; larger or tool-trimmed histories write a verified SHA-256 `0600` JSON archive under `$DSH_HOME/plugin-data/session-handoff/` (defaulting to `~/.dsh` when Host `DSH_HOME` is unset) and carry a message-aligned recent excerpt (`<= 24,000` chars) plus exact archive pointer.
2. **Bounded Incremental Summarization (`/handoff summarize` or `config.summarize: true`)**: Condenses only older uncovered history in `<= 40,000`-char requests (`summaryMaxTokens: 16384` for reasoning-model safety, independent `90s` per-chunk deadline nested under a `15m` operation budget, optional dedicated `summarizationProvider`/`summarizationModel` route) while preserving verbatim recent messages inline; automatically degrades to verified local archive on any non-user provider failure.
3. **Oversized Tool Output Trimming + Lossless Archiving**: Tool text blocks exceeding `maxToolResultChars` (`8,192` UTF-16 units) are surrogate-safely head/tail trimmed inline while `rawDelta` preserves the exact untruncated output in the content-addressed archive.
4. **Multi-Hop De-Nesting (`v4` Producer Spans)**: Chained handoffs (`Session A -> B -> C`) unwrap prior checkpoint and recent sections via exact producer-recorded character offsets (`source.sections`) without parsing untrusted delimiters, preserving ancestor lineage (`Prior lineage`) while keeping legacy v1–v3 handoffs intact.
5. **Physical Source Archive Discovery**: Bounded depth-2 lookup under `$DSH_HOME/sessions/<workspace>/<sourceId>/session.v4.jsonl.zstd` records the exact source log path when present and rejects traversal inputs.
6. **Restart-Safe Initialization Gate**: Real `AgentLoop` turn with explicit closed `step/start`/`step/end` and `agent/pre-step` `{ kind: 'reject' }` passes `restoreReleasedV4Artifact` and `JsonlSessionPersistence` multi-frame zstd reopen without dispatching any model call or reviving via outer injectors.
7. **Idempotency & Multi-Handoff Progression**: Identical retries reuse the named target without duplicate messages; incomplete drifted targets fail closed naming the target ID; completed handoffs cleanly permit subsequent handoffs when the user continues working in the source Session.
