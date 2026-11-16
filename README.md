# Session handoff

A DeepSeek Harness plugin that compacts a long conversation and continues it in a clean Session without copying the old event log.

## How it works

1. Click **Lightweight handoff** above the composer, or run `/handoff`.
2. The source Session must be idle.
3. The plugin runs an ordinary DSH manual compaction.
4. It creates a fresh Session with the same working directory, Agent preset, and selected model.
5. It injects the new compaction checkpoint, the latest completed working turn, and a read-only reference to the old Session.
6. The UI opens the new Session.

The injected handoff is user-role background context, not a system instruction.

## Automatic compaction

The first release deliberately does not migrate automatically. Automatic compaction leaves the handoff action available; the user chooses a safe idle boundary. This avoids moving a Session while tools, jobs, approvals, or child agents are active.

## Limits

- Running jobs, subagents, approvals, and plugin-local transient state are not migrated.
- The source archive is retained and must be treated as read-only.
- The latest completed turn has a configurable character limit; oversized turns fail explicitly rather than being silently truncated.
