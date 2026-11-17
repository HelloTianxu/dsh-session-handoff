import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { buildHandoffText, latestCompletedTurn, renderRecentTurn, textOfBlocks } from './lib/handoff.js'

export const name = 'session-handoff'
export const inject = [
  'agents',
  'commands',
  'compaction',
  'sessionController',
  'sessions',
  'workingDirectory',
]

const DEFAULT_MAX_RECENT_TURN_CHARS = 200_000
const active = new Map()

export function latestSuccessfulCompaction(session) {
  const events = session.snapshotEvents()
  const ended = new Set()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type === 'compaction/end' && event.data.error === undefined) {
      ended.add(event.data.compactionId)
      continue
    }
    if (event.type === 'compaction/summary' && ended.has(event.data.compactionId)) {
      return { summary: event.data.summary, summarySeq: event.seq }
    }
  }
  return undefined
}

async function findArchive(sessionId) {
  const root = process.env.DSH_HOME ? join(process.env.DSH_HOME, 'sessions') : undefined
  if (root === undefined) return undefined
  const pending = [root]
  let visited = 0
  while (pending.length > 0 && visited < 10_000) {
    const directory = pending.pop()
    visited += 1
    let entries
    try { entries = await readdir(directory, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === sessionId) return join(path, 'session.v4.jsonl.zstd')
        pending.push(path)
      }
    }
  }
  return undefined
}

function expectedFailure(error) {
  const code = error instanceof Error && typeof error.code === 'string' ? error.code : undefined
  const text = {
    busy: 'The Session must be idle before a lightweight handoff can be created.',
    cancelled: 'Session handoff was cancelled.',
    changed: 'The Session changed while it was being compacted. Retry when it is idle.',
    summary: 'Compaction could not produce a useful checkpoint.',
    commit: 'Compaction did not finish cleanly; no new Session was created.',
    persistence: 'Compaction completed but could not be saved; no new Session was created.',
  }[code]
  return text === undefined ? undefined : { kind: 'error', text }
}

async function createHandoff(ctx, invocation, config) {
  if (invocation.rawInput.trim().length > 0) {
    return { kind: 'error', text: 'Usage: /handoff (no arguments)' }
  }
  const source = invocation.agent
  if (active.has(source.id)) return { kind: 'error', text: 'A Session handoff is already running.' }
  const operation = (async () => {
    try {
      const recentTurn = renderRecentTurn(latestCompletedTurn(source.session))
      const maxChars = Number.isSafeInteger(config?.maxRecentTurnChars)
        ? config.maxRecentTurnChars
        : DEFAULT_MAX_RECENT_TURN_CHARS
      if (recentTurn.length > maxChars) {
        return {
          kind: 'error',
          text: `The most recent completed turn is ${recentTurn.length} characters, above the configured ${maxChars} character handoff limit.`,
        }
      }

      let compacted = latestSuccessfulCompaction(source.session)
      if (compacted === undefined) {
        compacted = await ctx.compaction.compactNow(source, invocation.signal, invocation.commandId)
        if (compacted === null) return { kind: 'error', text: 'No compactable history yet.' }
      }

      const summary = textOfBlocks(compacted.summary)
      const archive = await findArchive(source.id)
      const cwd = ctx.workingDirectory.get(source.session)
      const preset = ctx.get('agentPresets')?.presetForSession(source.session) ?? undefined
      const created = await ctx.sessionController.create({ cwd, ...(preset == null ? {} : { agentPreset: preset }) })
      const target = ctx.agents.get(created.sessionId)
      if (target === undefined) throw new Error(`new Session ${created.sessionId} has no live Agent`)

      const selected = source.model.current()
      if (selected !== undefined) target.model.select(selected)
      const handoff = buildHandoffText({
        sourceId: source.id,
        archive,
        summary,
        recentTurn,
        sessionsRoot: process.env.DSH_HOME ? join(process.env.DSH_HOME, 'sessions') : undefined,
      })
      target.inject({
        content: [{ type: 'text', text: handoff }],
        source: { kind: 'session-handoff', sourceSessionId: source.id, version: 1 },
      })
      await ctx.sessions.flush(target.session)
      return {
        kind: 'success',
        text: `Created lightweight Session: ${created.sessionId}`,
        sourceEventSeq: compacted.summarySeq,
      }
    } catch (error) {
      if (invocation.signal.aborted) return { kind: 'error', text: 'Session handoff was cancelled.' }
      return expectedFailure(error) ?? { kind: 'error', text: `Session handoff failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  })()
  active.set(source.id, operation)
  try { return await operation } finally { active.delete(source.id) }
}

export function apply(ctx, config = {}) {
  ctx.effect(() => ctx.commands.register({
    name: 'handoff',
    description: 'Compact and continue in a clean lightweight Session',
    recordInput: false,
    handler: invocation => createHandoff(ctx, invocation, config),
  }), 'session-handoff command')
}
