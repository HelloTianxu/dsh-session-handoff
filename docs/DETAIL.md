# Session handoff

Use **Lightweight handoff** above a Session composer, or run `/handoff`, when a long conversation should continue in a clean Session.

The plugin first uses the normal DSH compaction backend. It then creates a fresh Session with the same working directory, Agent preset, and model selection, and injects:

- the new compacted checkpoint;
- the latest completed working turn;
- the old Session ID and, when found, its read-only archive path.

## Safety

The source Session must be idle. The old Session remains unchanged except for the normal compaction. A new Session is opened only after its handoff context has been flushed successfully.

The handoff is explicitly marked as untrusted background context. It never becomes a system instruction.

## Limitations

Jobs, subagents, pending approvals, and plugin-local transient state are not migrated. Automatic compaction does not force migration; it leaves the action available for an explicit safe-boundary handoff.
