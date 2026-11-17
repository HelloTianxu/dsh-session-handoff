# Session handoff — isolated tested candidate

**This branch is a test candidate, not the currently installed plugin.** No live profile installation, GUI interaction, network access or real-model request is performed by its test suite.

## Behavior

- Read only the current model-visible surface, not the append-only event log. Use its latest surviving compaction/handoff checkpoint and **all** uncovered messages, including retained tails whose events predate compaction.
- Keep a checkpoint ≤16,000 characters and a combined payload ≤100,000 characters losslessly, without a summarization call. Larger payloads are sequentially reduced; each request contains the running checkpoint and one new chunk, with a hard 40,000-character request cap. There are no tools. Each call has a 55-second deadline; the operation has a 15-minute deadline. Character budgets are not tokenizer-specific token guarantees.
- Discard private reasoning and tool-registry blocks. Preserve task text, tool calls/results, attachment references and producer context as inert historical data. The result is explicitly untrusted user-role background, not system instructions or renewed authorization.
- Create under the source workspace, then set the effective working directory separately. This preserves a worktree without trying to attach its path as the workspace root.
- Initialize through a real Agent driver turn and a scoped pre-step gate. Commit an empty system head and the background; return an empty admitted batch. The driver closes its turn without opening a model step. The next normal user turn assembles its current system prompt. No fake turn zero is written.
- Verify exact history and await durable flush before returning a navigation target. The client rejects malformed responses and prevents duplicate clicks and stale navigation after Session changes/unmount.
- Within one plugin lifetime, retries reuse a named target and committed message. Failed initialization remains fail-closed and reports the target ID rather than silently creating more Sessions.

## Tests

Use the installed Desktop Electron runtime so the real packaged DSH implementations can be loaded from ASAR:

```bash
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" \
  --experimental-test-coverage \
  --test-coverage-include='index.js' \
  --test-coverage-include='client.js' \
  --test-coverage-include='lib/*.js' \
  --test-coverage-lines=95 --test-coverage-branches=95 \
  --test-coverage-functions=95 --test tests/*.test.mjs
```

`DSH_INSTALL_DIR` must identify the matching installed CLI package. Missing runtime contracts fail rather than silently skip. No packages are installed. `npm run test:coverage` is equivalent when Node can resolve the installed distribution.

See [verification report](reports/VERIFICATION.md) and [raw coverage output](reports/coverage.txt).

## Limits

- Tests prove bounded input, protocol behavior and orchestration; they do not prove real-model summary quality or production GUI rendering.
- The real driver still resolves tools and assembles prompt hooks before the gate; third-party hook side effects are outside the tested model-dispatch guarantee.
- Idempotency is process-local, not crash-durable. Failed targets are named and retained, not deleted. Repeated invocation after plugin reload can create another target.
- Running jobs, subagents, pending approvals and transient plugin state are not migrated. Permission settings follow the target preset/deployment; explicit source permission migration is not implemented.
- History read-only treatment is an instruction, not filesystem enforcement.
- Automatic migration/suggestion is not implemented. Existing historical design documents are proposals, not evidence of current behavior.
