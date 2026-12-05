# dsh-session-handoff

**Lightweight Session Continuation for DeepSeek Harness**: carry essential working state into a **clean, fresh Session** at user-chosen idle boundaries—with zero full-history prefill spikes, zero inherited event-log bloat, and zero data loss.

**English** | [简体中文](README.md)

![Version](https://img.shields.io/badge/version-0.6.0-blue)
![DSH Compatibility](https://img.shields.io/badge/DSH-%3E%3D0.2.2--rc.3-purple)
![Coverage](https://img.shields.io/badge/coverage-100%25%20lines%20%7C%2097.5%25%20branches-brightgreen)
![License](https://img.shields.io/badge/license-MIT-green)

---

## Why `dsh-session-handoff`?

During long-running coding and debugging sessions, agent conversations quickly accumulate hundreds of thousands of characters and tens of thousands of log events. Built-in in-place compaction (`@deepseek-ai/dsh-compaction-basic`) optimizes for one narrow assumption—**that a cloud provider's prefix cache is always warm and practically free**:

1. **Unbounded Prefill Spikes When Prefix Cache Misses**
   To reuse a warm prefix cache, built-in compaction replays `system prompt + tools + the oldest ~84% of history` byte-for-byte into the summarizer call. On **local GPU deployments** (DGX Spark, vLLM, SGLang, MLX) or multi-tenant KV pools where prefixes are evicted under memory pressure, every compaction degrades into a **100k–220k+ token uncached prefill** that stalls the session for minutes.
2. **Double Prefill Penalty from In-Place Replacement**
   Replacing older messages in-place invalidates the KV prefix of the retained ~16% recent tail, forcing the very next normal turn to re-prefill both the summary and the tail all over again.
3. **Premature Blocking Triggers from Upfront Output Reservation**
   The default trigger `floor(min(W * 0.8, W - O - 65536))` subtracts the model's declared `maxTokens` (`O`) upfront—meaning a 512k-window local model declaring a 256k output cap triggers blocking pre-step compaction at just 196k estimated tokens (37.5% of the window).
4. **Ever-Growing Append-Only Event Logs**
   In-place compaction only shrinks the derived model surface while keeping all 20,000+ historical events in the Session log, slowing down replay, projection, rewind, and UI responsiveness. Native `Session Fork` likewise copies the old event prefix forward.

### Paradigm Comparison

Instead of tuning in-place compaction thresholds, `dsh-session-handoff` replaces the continuation primitive itself—moving from **implicit in-place history rewriting** to **explicit checkpoint handoff + bounded hot context + cold episodic archive pointers**:

| Dimension | Built-in Compaction (`compaction-basic`) | Native `Session Fork` | **`dsh-session-handoff`** |
| :--- | :--- | :--- | :--- |
| **Default LLM Call Cost** | Replays ~84% of full history (unbounded) | 0 (carries full history forward) | **0 model calls by default (0 tokens, instant)** |
| **Opt-in Summarizer Bound** | Unbounded (scales with window) | — | **Strictly bounded (`<= 40k` chars/chunk, cache-independent)** |
| **Target Session Event Log** | Retains all old events forever | Copies source event prefix | **Clean fresh log (1 closed initialization step)** |
| **Recent Context Fidelity** | Retains tail messages | Full copy | **Message-aligned verbatim recent turns (`<= 24k` chars)** |
| **Giant Tool Outputs** | Mutates in-place only if pruner mounted | Copied verbatim | **Head/tail trimmed inline + exact raw output archived on disk** |
| **Cold History Lookup** | Shadowed and hidden from model | Occupies GPU KV cache | **Cites read-only `.v4.jsonl.zstd` & SHA-256 JSON archive paths** |
| **Repeated Chained Use** | Repeatedly invalidates KV prefix | Multiplies event logs | **Offset-verified unwrapping (zero Russian-doll nesting)** |

---

## Key Features & Architecture

```mermaid
flowchart LR
  S["Source Session (Idle)<br/>Model-visible surface"] --> C["checkpointAndDelta<br/>Strip private reasoning · Trim >8k tool noise<br/>Unwrap prior handoff spans"]
  C -->|"Default /handoff (0 LLM calls)"| M["<= 48k chars lossless inline<br/>Larger payloads archived to verified SHA-256 JSON"]
  C -->|"/handoff summarize (opt-in)"| L["Bounded-chunk LLM reduction (<=40k/chunk)<br/>+ Verbatim recent messages<br/>Auto-fallback to disk archive on failure"]
  M --> T["Clean Target Session<br/>Same Workspace / Worktree / Preset / Model<br/>Closed init step + read-only archive pointers"]
  L --> T
```

1. **Instant, Model-Free Handoff by Default**
   Click **Lightweight handoff** below the composer or run `/handoff`:
   - Compact, untrimmed payloads (`<= 48,000` chars) transfer inline with **zero model calls and zero disk writes**.
   - Larger or tool-trimmed histories automatically persist the **byte-exact untruncated capture** to a content-addressed file at `~/.dsh/plugin-data/session-handoff/<sha256>.json` (`0600` permissions, exclusive creation, post-write verification), while injecting the active checkpoint, message-aligned recent turns (`<= 24,000` chars), and exact archive path into the new Session.
2. **Opt-In Bounded Incremental Summarization (`/handoff summarize`) Built for Reasoning Models**
   Run `/handoff summarize` (or set `summarize: true` in config) when you want an LLM-condensed milestone checkpoint:
   - Condenses **only older history** in `<= 40,000`-character bounded chunks while **keeping recent messages verbatim** in `<recent-working-context>`.
   - Defaults to `summaryMaxTokens: 16384` and an independent `90s` per-chunk timeout so local reasoning models (DeepSeek, Qwen3, etc.) never fail closed due to internal `<think>` token consumption.
   - Supports routing summarization to a dedicated lightweight `summarizationProvider` + `summarizationModel`, and automatically falls back to the verified local archive if the provider errors or times out.
3. **Inline Tool-Spam Trimming with Lossless Disk Preservation**
   Individual `tool` text blocks exceeding `8,192` characters (such as large `cat` outputs or build logs) are surrogate-safely head/tail trimmed inline so a single log dump never crowds out surrounding user/assistant turns, while the full raw output remains saved in the archive.
4. **Zero-Nesting Multi-Hop Chains**
   Across `Session A -> Session B -> Session C`, producer-recorded character spans (`source.sections`) unwrap the prior checkpoint and recent context cleanly—without parsing untrusted text delimiters—and maintain a bounded `Prior lineage` breadcrumb trail.
5. **Restart-Safe Real-Driver Admission & Strict Prompt-Injection Framing**
   Initializes the target through a real model-free `AgentLoop` turn with a closed `step/start`–`step/end` bracket and explicit `agent/pre-step` rejection:
   - Survives DSH's strict restart format validator (`restoreReleasedV4Artifact` and multi-frame Zstandard persistence);
   - Preserves Workspace membership and Git worktree subdirectories;
   - Commits handoff material strictly as untrusted `user`-role background—never as `system` or `developer` instructions, and never auto-starts a model turn.

---

## Installation & Recommended Setup

### 1. Install the Plugin

Requires DeepSeek Harness `>= 0.2.2-rc.3`.

**Option A: Install Directly from GitHub (Recommended)**

In the DeepSeek Harness Plugin Manager UI, install from GitHub using:

```text
https://github.com/HelloTianxu/dsh-session-handoff
```

Or add the `github:` spec directly to your DSH profile (e.g. `~/.dsh/profiles/desktop/package.json`) and list it under `dsh.profile.bundles`:

```json
{
  "dependencies": {
    "@local/dsh-session-handoff": "github:HelloTianxu/dsh-session-handoff"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@local/dsh-session-handoff"
      ]
    }
  }
}
```

**Option B: Local Clone & Link (For Development)**

```bash
git clone https://github.com/HelloTianxu/dsh-session-handoff.git
```

Point the dependency to `"link:/path/to/dsh-session-handoff"` in your profile's `package.json`, run `pnpm install` inside the profile directory, and restart/reload DSH. The bundled `cordis.patch.yml` mounts the plugin automatically with zero required configuration.

### 2. Recommended Pairing: Disable Automatic In-Place Compaction

For local GPU deployments, disable automatic pre-step compaction in `cordis.patch.yml` (keeping manual `/compact` available as an optional fallback) and use `/handoff` at natural task boundaries:

```yaml
- id: compaction-basic
  name: "@deepseek-ai/dsh-compaction-basic"
  config:
    auto: false
    maxTokens: 16384
```

---

## Usage

### Composer Button

When a Session is idle, click **Lightweight handoff** (`轻量续接`) in the composer dock. Once persistence flush and history verification succeed, the UI opens the newly created Session in the same Workspace.

### Slash Commands

| Command | Behavior |
| :--- | :--- |
| `/handoff` | Uses the configured default mode (`raw` instant model-free handoff by default, or incremental summarization if `summarize: true`) |
| `/handoff summarize`<br/>(or `/handoff --summarize`) | **Bounded incremental LLM summarization**: condenses older turns into an updated checkpoint, preserves recent messages verbatim, and falls back to disk archiving if the provider fails |
| `/handoff raw`<br/>(or `/handoff --no-summarize`) | **Forced model-free handoff**: bypasses LLM calls even when `summarize: true` is configured |

---

## Configuration Reference

Override `session-handoff` in your profile's `cordis.patch.yml` to customize budgets, timeouts, or a dedicated summarization model:

```yaml
- id: session-handoff
  name: "@local/dsh-session-handoff"
  config:
    summarize: false
    maxInlineChars: 48000
    maxSummaryChars: 16000
    recentChars: 24000
    maxToolResultChars: 8192
    summaryMaxTokens: 16384
    callTimeoutMs: 90000
    operationTimeoutMs: 900000
    # Optional paired override to offload summarization from the main coding model:
    # summarizationProvider: "omlx"
    # summarizationModel: "Qwen3.5-9B"
```

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `summarize` | `boolean` | `false` | Whether `/handoff` and the UI button run incremental LLM summarization by default |
| `maxInlineChars` | `number` | `48000` | Maximum combined inline character budget before archiving or summarizing (`maxSummaryChars + recentChars <= maxInlineChars`) |
| `maxSummaryChars` | `number` | `16000` | Maximum character budget for the checkpoint summary |
| `recentChars` | `number` | `24000` | Maximum character budget for verbatim recent messages in `<recent-working-context>` |
| `maxToolResultChars` | `number` | `8192` | Per-block `tool` text threshold; larger blocks are head/tail trimmed inline and archived losslessly |
| `summaryMaxTokens` | `number` | `16384` | `maxTokens` cap per summarizer call (includes hidden reasoning tokens on thinking models) |
| `callTimeoutMs` | `number` | `90000` | Per-chunk LLM call timeout in milliseconds |
| `operationTimeoutMs` | `number` | `900000` | Total sequential summarization timeout in milliseconds (`>= callTimeoutMs`) |
| `summarizationProvider` | `string` | `""` | Optional provider override for summarization (must be paired with `summarizationModel`) |
| `summarizationModel` | `string` | `""` | Optional model override for summarization (must be paired with `summarizationProvider`) |

---

## Boundaries & Trade-offs

- **Milestone boundaries, not mid-turn hot migration**: The source Session must be `idle`. Historical tool calls and results are carried over as structured inert background rather than live paired `tool-call` protocol state.
- **Transient runtime state stays behind**: Active background jobs, subagents, pending tool approvals, and plugin-local memory state are not migrated.
- **Read-only source archive**: The source Session is never mutated; its event log and any generated SHA-256 capture files remain available on disk for read-only inspection.

---

## Verification & Testing

The package has zero runtime npm dependencies and validates directly against the installed DeepSeek Harness runtime (`AgentLoop`, `SessionStore`, V4 restore validator, and multi-frame Zstandard persistence) with enforced **>= 95% line, branch, and function coverage**:

```bash
npm run check

DSH_INSTALL_DIR="/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host" \
ELECTRON_RUN_AS_NODE=1 "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness" \
  --experimental-test-coverage \
  --test-coverage-include='index.js' \
  --test-coverage-include='client.js' \
  --test-coverage-include='lib/*.js' \
  --test-coverage-lines=95 \
  --test-coverage-branches=95 \
  --test-coverage-functions=95 \
  --test tests/*.test.mjs
```

See [reports/VERIFICATION.md](reports/VERIFICATION.md) for full fault-matrix and restart-validation results.

## License

[MIT](LICENSE)
