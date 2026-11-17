import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { buildHandoffText, textOfBlocks } from './lib/handoff.js'
import { checkpointAndDelta, boundedCheckpoint } from './lib/incremental.js'

export const name = 'session-handoff'
export const inject = ['agents', 'commands', 'llm', 'sessionController', 'sessions', 'workingDirectory']

const message = (role, content, source) => ({ id: randomUUID(), role, content, source })
const errorText = error => error instanceof Error ? error.message : String(error)

/** Use a real, model-free driver turn; never invent turn numbers. */
export async function admitHandoff(target, handoff, sourceId) {
  const input = message('user', [{ type: 'text', text: handoff }], {
    kind: 'session-handoff', form: 'notice',
    summary: '续接上下文已载入：摘要、未覆盖增量与旧会话引用。发送下一条消息即可继续。',
    sourceSessionId: sourceId, version: 3,
  })
  let admitted = false
  const dispose = target.ctx.on('agent/pre-step', (payload) => {
    // This scoped listener exists only for initialization. Fail closed rather
    // than allowing an unrelated or changed batch to reach the provider.
    if (payload.agent !== target || !payload.messages.some(m => m.id === input.id)
        || payload.messages.some(m => m.id !== input.id && m.source.kind === 'user')) {
      return { kind: 'reject' }
    }
    target.session.append([
      ['system/message', { turn: payload.turn, step: payload.step,
        message: message('system', [], { kind: 'system-prompt' }) }, { surfaceOp: 'append' }],
      ...payload.messages.map(m => ['user/message', m, { surfaceOp: 'append' }]),
    ])
    admitted = true
    // The driver's documented empty initial batch closes its real turn without
    // opening a step or invoking a model. Its next turn fills the empty head.
    return { kind: 'enter', messages: [] }
  })
  try {
    target.followup(input)
    await target.whenIdle()
    if (!admitted) throw new Error('Target initialization did not admit the handoff.')
  } finally {
    dispose()
  }
  return input.id
}

function assertUnchanged(source, seq, signal) {
  signal.throwIfAborted()
  if (source.status !== 'idle') throw new Error('The source Session must be idle.')
  if (source.session.seq !== seq) throw new Error('The source Session changed during handoff. Retry when it is idle.')
}

function verifyTarget(record) {
  const found = record.target.session.deriveMessages().find(m => m.id === record.messageId)
  if (!found || found.role !== 'user' || found.source.kind !== 'session-handoff'
      || textOfBlocks(found.content) !== record.handoff) {
    throw new Error('Target history does not contain the exact committed handoff.')
  }
}

/** State belongs to one plugin installation, never leaks between profiles. */
export function createHandoffHandler(ctx) {
  const active = new Set()
  const attempts = new Map()
  return async invocation => {
    const { agent: source, signal } = invocation
    if (invocation.rawInput.trim()) return { kind: 'error', text: 'Usage: /handoff (no arguments)' }
    if (active.has(source.id)) return { kind: 'error', text: 'A Session handoff is already running.' }
    active.add(source.id)
    let record
    try {
      const seq = source.session.seq
      assertUnchanged(source, seq, signal)
      const captured = checkpointAndDelta(source.session)
      if (!captured.summary && !captured.delta) throw new Error('No conversation history to hand off.')
      const cwd = ctx.workingDirectory.get(source.session)
      const preset = ctx.get('agentPresets')?.presetForSession(source.session)
      const workspace = ctx.get('workspaceRegistry')?.list().find(item => item.sessionIds.includes(source.id))
      const selected = source.model.current()
      if (!selected) throw new Error('No model selected for the target Session.')
      const key = createHash('sha256').update(JSON.stringify({ captured, cwd, preset, selected, workspace: workspace?.id })).digest('hex')
      record = attempts.get(source.id)
      if (record && record.key !== key) {
        throw new Error(`A previous target ${record.id} exists for different source content. Review it before retrying.`)
      }
      if (!record) {
        const reduced = await boundedCheckpoint(ctx, source, signal, captured)
        assertUnchanged(source, seq, signal)
        const handoff = buildHandoffText({ sourceId: source.id, summary: reduced.summary,
          recentTurn: reduced.delta,
          sessionsRoot: process.env.DSH_HOME ? join(process.env.DSH_HOME, 'sessions') : undefined })
        record = { key, id: `session-${randomUUID()}`, handoff }
        attempts.set(source.id, record)
      }
      if (!record.target) {
        // Named creation makes response-loss retries reuse the same blank.
        const created = await ctx.sessionController.create({ sessionId: record.id,
          ...(workspace ? { workspaceId: workspace.id } : { cwd }),
          ...(preset == null ? {} : { agentPreset: preset }) })
        record.id = created.sessionId
        record.target = ctx.agents.get(record.id)
        if (!record.target) throw new Error('Created Session has no live Agent.')
      }
      const target = record.target
      assertUnchanged(source, seq, signal)
      if (target.status !== 'idle') throw new Error('The target Session is busy; retry when idle.')
      if (!record.messageId) {
        if (record.admissionStarted) throw new Error('Target initialization previously failed; review the named target before retrying.')
        if (ctx.workingDirectory.get(target.session) !== cwd) await ctx.workingDirectory.set(target, cwd, signal)
        target.model.select(selected)
        assertUnchanged(source, seq, signal)
        record.admissionStarted = true
        record.messageId = await admitHandoff(target, record.handoff, source.id)
      }
      assertUnchanged(source, seq, signal)
      verifyTarget(record)
      await ctx.sessions.flush(target.session)
      assertUnchanged(source, seq, signal)
      verifyTarget(record)
      return { kind: 'success', text: `Created lightweight Session: ${record.id}` }
    } catch (error) {
      const detail = signal.aborted ? 'Session handoff was cancelled.' : errorText(error)
      return { kind: 'error', text: `Session handoff failed: ${detail}${record ? ` Target: ${record.id}; no navigation performed.` : ''}` }
    } finally {
      active.delete(source.id)
    }
  }
}

export function apply(ctx) {
  const handler = createHandoffHandler(ctx)
  ctx.effect(() => ctx.commands.register({
    name: 'handoff', description: 'Continue from the active checkpoint and uncovered history',
    recordInput: false, handler,
  }), 'session-handoff command')
}
