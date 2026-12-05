import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { buildHandoffEnvelope, textOfBlocks } from './lib/handoff.js'
import { checkpointAndDelta, resolveHandoffConfig } from './lib/incremental.js'
import { recoverableCheckpoint, resolveDshHome } from './lib/recovery.js'

export const name = 'session-handoff'
export const inject = ['agents', 'commands', 'llm', 'sessionController', 'sessions', 'workingDirectory']

const message = (role, content, source) => ({ id: randomUUID(), role, content, source })
const errorText = error => error instanceof Error ? error.message : String(error)

export function parseHandoffMode(rawInput, defaultSummarize = false) {
  const token = rawInput.trim()
  if (token === '') return { ok: true, attemptSummary: defaultSummarize }
  if (token === 'summarize' || token === '--summarize') return { ok: true, attemptSummary: true }
  if (token === 'raw' || token === '--no-summarize') return { ok: true, attemptSummary: false }
  return { ok: false, error: 'Usage: /handoff [summarize | raw]' }
}

export async function locateSourceArchive(sessionsRoot, sourceId, { io = fs, signal } = {}) {
  if (
    typeof sessionsRoot !== 'string'
    || !isAbsolute(sessionsRoot)
    || typeof sourceId !== 'string'
    || sourceId.length === 0
    || sourceId === '.'
    || sourceId === '..'
    || /[/\\]/.test(sourceId)
  ) {
    return undefined
  }
  let entries
  try {
    entries = await io.readdir(sessionsRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    signal?.throwIfAborted()
    if (!entry.isDirectory()) continue
    const candidate = join(sessionsRoot, entry.name, sourceId, 'session.v4.jsonl.zstd')
    try {
      const stat = await io.stat(candidate)
      if (stat.isFile()) return candidate
    } catch {}
  }
  return undefined
}

function resolveSessionsRoot() {
  try {
    return join(resolveDshHome(), 'sessions')
  } catch {
    return undefined
  }
}

/** Use a real, model-free driver turn; never invent turn numbers. */
export async function admitHandoff(target, handoffOrEnvelope, sourceId, { signal = new AbortController().signal, deadline = AbortSignal.timeout(55_000) } = {}) {
  const envelope = typeof handoffOrEnvelope === 'string'
    ? { text: handoffOrEnvelope }
    : handoffOrEnvelope
  const input = message('user', [{ type: 'text', text: envelope.text }], {
    kind: 'session-handoff',
    form: 'notice',
    summary: '续接上下文已载入：摘要、近期对话与旧会话只读引用。发送下一条消息即可继续。',
    sourceSessionId: sourceId,
    ...(envelope.lineage?.length ? { lineage: envelope.lineage } : {}),
    ...(envelope.sections ? { sections: envelope.sections } : {}),
    version: 4,
  })
  const control = AbortSignal.any([signal, deadline])
  control.throwIfAborted()
  const cancel = () => target.cancel({ kind: 'user' }, { keepInbox: true })
  control.addEventListener('abort', cancel, { once: true })
  let admitted = false
  let driverError
  const stopErrors = target.ctx.on('agent/error', payload => { driverError = payload.error })
  const dispose = target.ctx.on('agent/pre-step', (payload) => {
    // This scoped listener exists only for initialization. Fail closed rather
    // than allowing an unrelated or changed batch to reach the provider.
    if (payload.agent !== target || !payload.messages.some(m => m.id === input.id)
        || payload.messages.some(m => m.id !== input.id && m.source.kind === 'user')) {
      for (const pending of payload.messages) target.inbox.append('next-turn', pending)
      return { kind: 'reject' }
    }
    // A rejecting pre-step never opens a driver step, yet a system message is
    // only legal inside an open turn *and* step, and turn/end requires no open
    // step. Bracket the initialization messages in one explicit closed step so
    // the stored log survives the strict restart validator.
    const events = target.session.snapshotEvents()
    const lastStep = events.findLast(e => e.type === 'step/start' || e.type === 'step/end')
    const open = lastStep?.type === 'step/start'
      && lastStep.data.turn === payload.turn && lastStep.data.step === payload.step
    target.session.append([
      ...open ? [] : [['step/start', { turn: payload.turn, step: payload.step }]],
      ['system/message', { turn: payload.turn, step: payload.step,
        message: message('system', [], { kind: 'system-prompt' }) }, { surfaceOp: 'append' }],
      ...payload.messages.map(m => ['user/message', m, { surfaceOp: 'append' }]),
      ...open ? [] : [['step/end', { turn: payload.turn, step: payload.step }]],
    ])
    admitted = true
    // Explicit rejection preserves the committed background while blocking the
    // synthetic initialization turn, even when outer hooks add runtime messages.
    // The next real user turn uses the normal prompt assembly.
    return { kind: 'reject' }
  })
  try {
    target.followup(input)
    await target.whenIdle()
    control.throwIfAborted()
    if (driverError) throw driverError
    if (!admitted) throw new Error('Target initialization did not admit the handoff.')
  } finally {
    dispose()
    stopErrors()
    control.removeEventListener('abort', cancel)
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
export function createHandoffHandler(ctx, rawConfig = {}, { io = fs } = {}) {
  const config = resolveHandoffConfig(rawConfig)
  const active = new Set()
  const attempts = new Map()
  return async invocation => {
    const { agent: source, signal } = invocation
    const parsed = parseHandoffMode(invocation.rawInput, config.summarize)
    if (!parsed.ok) return { kind: 'error', text: parsed.error }
    if (active.has(source.id)) return { kind: 'error', text: 'A Session handoff is already running.' }
    active.add(source.id)
    let record
    try {
      const seq = source.session.seq
      assertUnchanged(source, seq, signal)
      const captured = checkpointAndDelta(source.session, { maxToolResultChars: config.maxToolResultChars })
      if (!captured.summary && !captured.delta) throw new Error('No conversation history to hand off.')
      const cwd = ctx.workingDirectory.get(source.session)
      const preset = ctx.get('agentPresets')?.presetForSession(source.session)
      const workspace = ctx.get('workspaceRegistry')?.list().find(item => item.sessionIds.includes(source.id))
      const selected = source.model.current()
      if (!selected) throw new Error('No model selected for the target Session.')
      const key = createHash('sha256').update(JSON.stringify({
        summary: captured.summary,
        rawDelta: captured.rawDelta,
        lineage: captured.lineage,
        attemptSummary: parsed.attemptSummary,
        cwd,
        preset,
        selected,
        workspace: workspace?.id,
      })).digest('hex')
      record = attempts.get(source.id)
      if (record && record.key !== key) {
        if (!record.completed) {
          throw new Error(`A previous target ${record.id} exists for different source content. Review it before retrying.`)
        }
        record = undefined
      }
      if (!record) {
        const reduced = await recoverableCheckpoint(ctx, source, signal, captured, {
          attemptSummary: parsed.attemptSummary,
          config,
        })
        assertUnchanged(source, seq, signal)
        const sessionsRoot = resolveSessionsRoot()
        const sourceArchive = await locateSourceArchive(sessionsRoot, source.id, { io, signal })
        assertUnchanged(source, seq, signal)
        const envelope = buildHandoffEnvelope({
          sourceId: source.id,
          lineage: captured.lineage,
          summary: reduced.summary,
          recentTurn: reduced.delta,
          sourceArchive,
          sessionsRoot,
        })
        record = { key, id: `session-${randomUUID()}`, handoff: envelope.text, envelope, completed: false }
        attempts.set(source.id, record)
      }
      if (!record.target) {
        // Named creation makes response-loss retries reuse the same blank.
        const created = await ctx.sessionController.create({
          sessionId: record.id,
          ...(workspace ? { workspaceId: workspace.id } : { cwd }),
          ...(preset == null ? {} : { agentPreset: preset }),
        })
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
        record.messageId = await admitHandoff(target, record.envelope, source.id, { signal })
      }
      assertUnchanged(source, seq, signal)
      verifyTarget(record)
      await ctx.sessions.flush(target.session)
      assertUnchanged(source, seq, signal)
      verifyTarget(record)
      record.completed = true
      return { kind: 'success', text: `Created lightweight Session: ${record.id}` }
    } catch (error) {
      const detail = signal.aborted ? 'Session handoff was cancelled.' : errorText(error)
      return { kind: 'error', text: `Session handoff failed: ${detail}${record ? ` Target: ${record.id}; no navigation performed.` : ''}` }
    } finally {
      active.delete(source.id)
    }
  }
}

export function apply(ctx, config = {}) {
  const handler = createHandoffHandler(ctx, config)
  ctx.effect(() => ctx.commands.register({
    name: 'handoff',
    description: 'Continue in a clean lightweight Session (/handoff [summarize | raw])',
    recordInput: false,
    handler,
  }), 'session-handoff command')
}
