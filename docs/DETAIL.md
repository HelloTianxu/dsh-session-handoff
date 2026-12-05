# Session Handoff

Continue a long conversation in a fresh, clean Session—without full-history prefill spikes, prefix-cache invalidation penalties, or inherited event-log bloat.

## Usage

- Click **Lightweight handoff** in the composer dock, or run `/handoff` for an **instant, zero-LLM handoff** (no model call, zero prefill wait).
- Run `/handoff summarize` when you want bounded-chunk incremental LLM condensation of older turns while keeping recent messages verbatim.
- Run `/handoff raw` to force zero-LLM mode even when `summarize: true` is enabled in plugin configuration.

## What Gets Carried Over

1. **Active Checkpoint**: Reuses the latest compaction or prior handoff summary without Russian-doll nesting across chained handoffs.
2. **Message-Aligned Recent Context**: Preserves recent user/assistant/tool messages intact; oversized tool outputs (`> 8,192` chars) are head/tail trimmed inline while archived losslessly on disk.
3. **Read-Only Episodic Pointers**: Records the source Session ID, ancestor lineage, physical `.v4.jsonl.zstd` archive path (when present), and content-addressed SHA-256 capture archive (`~/.dsh/plugin-data/session-handoff/<sha256>.json`) for on-demand lookup.

## Safety Guarantees

- **Idle-boundary only**: Never interrupts an active turn; fails closed if the source Session changes mid-handoff.
- **Untrusted framing**: Committed as a `user`-role background notice inside a restart-safe closed step—never elevated to `system` or `developer` instructions, and never auto-starts a model turn.
- **Zero data loss**: Any truncated or middle-trimmed payload is backed by a verified `0600` local archive before navigation occurs.

## Limitations

Running background jobs, active subagents, pending tool approvals, and plugin-local transient state are deliberately not migrated.
