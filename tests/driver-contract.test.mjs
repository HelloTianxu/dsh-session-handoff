import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { pathToFileURL } from 'node:url'
import { admitHandoff } from '../index.js'
import { buildHandoffEnvelope } from '../lib/handoff.js'
import { checkpointAndDelta } from '../lib/incremental.js'

// Installed implementations only; no network, GUI, provider or disk persistence.
// ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/driver-contract.test.mjs
const anchor = process.env.DSH_INSTALL_DIR
if (!anchor) throw new Error('DSH_INSTALL_DIR is required; installed contracts must not skip.')
const installedTest = test
const load = anchor && (name => import(pathToFileURL(createRequire(`${anchor}/package.json`).resolve(name)).href))
const { Context } = anchor ? await load('@deepseek-ai/cordis') : {}
const { AgentLoop } = anchor ? await load('@deepseek-ai/dsh-agent-loop') : {}
const { AgentRegistry } = anchor ? await load('@deepseek-ai/dsh-agent') : {}
const { SessionStore, Session } = anchor ? await load('@deepseek-ai/dsh-session') : {}
const { SessionProjectionRegistry } = anchor ? await load('@deepseek-ai/dsh-session-projection') : {}
const { createUserMessage } = anchor ? await load('@deepseek-ai/dsh-llm') : {}
const { KNOWN_SESSION_EVENT_TYPES } = anchor ? await load('@deepseek-ai/dsh-session') : {}
// The exact validator the Host runs when it reopens a stored Session. The
// in-memory Session accepts an invalid relationship; only this refuses it.
const { restoreReleasedV4Artifact } = anchor ? await load('@deepseek-ai/dsh-session-format-v3-to-v4') : {}

function assertRestorable(session) {
  // An in-memory Session never carries delegationDepth; the persisted header of
  // a root Session records 0. Add only the field the store would have written.
  const header = { ...session.header, delegationDepth: 0 }
  delete header.type
  const events = session.snapshotEvents().map((event, index) => {
    assert.equal(event.seq, index)
    return JSON.parse(JSON.stringify(event))
  })
  restoreReleasedV4Artifact({ header, events, inheritedEventCount: 0 }, KNOWN_SESSION_EVENT_TYPES)
}

const persistenceModule = anchor ? await load('@deepseek-ai/dsh-session-persistence-jsonl') : {}

/**
 * Store the driver's own events the way the installed writer lays them out, then
 * reopen them through the installed reader. This catches what an in-memory
 * Session cannot: a header that is not its own frame, or a missing event time.
 */
async function assertStoredLogReopens(t, session, id) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-handoff-log-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  // A Session without cwd is stored under the reader's `_no-cwd` key.
  const dir = join(root, '_no-cwd', id)
  mkdirSync(dir, { recursive: true })
  const header = { ...session.header, delegationDepth: 0 }
  delete header.type
  const events = session.snapshotEvents().map(event => JSON.parse(JSON.stringify(event)))
  const frame = text => zstdCompressSync(Buffer.from(text), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  // The stored first line is the physical header row, which carries `type`.
  const storedHeader = { type: 'session', ...session.header, delegationDepth: 0 }
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame(`${JSON.stringify(storedHeader)}\n`),
    frame(events.map(event => `${JSON.stringify(event)}\n`).join('')),
  ]))
  const ctx = new Context()
  await ctx.plugin(persistenceModule, { root, compression: 'zstd' }).await()
  t.after(async () => { await ctx.fiber.dispose() })
  const persistence = ctx.get('sessionPersistence')
  assert.equal((await persistence.list()).some(entry => entry.header.id === id), true)
  const handle = await persistence.open(id)
  t.after(async () => { await handle.close() })
  const stored = Array.from((await handle.read(0, Number.MAX_SAFE_INTEGER)).events)
  assert.deepEqual(stored.map(event => event.type), events.map(event => event.type))
  for (const event of stored) assert.equal(typeof event.time, 'number', `${event.type} ${event.seq} lacks time`)
}

// Execute the exact installed list fold; this pure function is not exported by
// the package bundle. No hand-copied implementation or synthetic blank rule.
const listSource = readFileSync(join(dirname(anchor), 'dsh-api-session-controller/src/list.ts'), 'utf8')
const listFunction = listSource.slice(listSource.indexOf('export function applySessionListMetadata('), listSource.indexOf('\n}\n', listSource.indexOf('export function applySessionListMetadata(')) + 2)
const applyMetadata = new Function(`${stripTypeScriptTypes(listFunction.replace('export ', ''))}; return applySessionListMetadata`)()

async function fixture(t, systemPromptUpdate = 'in-history') {
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose() })
  const calls = { prepare: 0, stream: 0, resolve: 0, assemble: 0, disposed: 0, requests: [], errors: [] }
  ctx.on('agent/error', payload => calls.errors.push(payload.error))
  ctx.provide('llm', {
    async prepareCall(config) {
      calls.prepare++
      return { config, adapterDefaults: {}, systemPromptUpdate, async *stream(request) {
        calls.stream++
        calls.requests.push(request)
        yield { type: 'text-delta', index: 0, text: 'stub response' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
    stream() { assert.fail('unexpected unprepared dispatch') },
  })
  ctx.provide('tools', { async resolve() {
    calls.resolve++
    return { schemas: [], dispose() { calls.disposed++ } }
  } })
  ctx.provide('systemPrompt', {
    variable() {},
    async assemble() {
      calls.assemble++
      return { sections: [{ name: 'test', text: 'REAL NEXT SYSTEM', interpolate: false }], contexts: [], variables: {}, tools: [] }
    },
    refreshContext(assembly) { return assembly },
  })
  await ctx.plugin(SessionStore).await()
  await ctx.plugin(SessionProjectionRegistry).await()
  await ctx.plugin(AgentRegistry).await()
  await ctx.plugin(AgentLoop, { agents: [] }).await()
  return { ctx, calls }
}

installedTest('concurrent human input is rejected rather than silently consumed as background', { timeout: 15000 }, async t => {
  const { ctx, calls } = await fixture(t)
  const target = await ctx.agentLoop.create('contract-concurrent', { provider: 'contract-only', model: 'never-network' })
  target.inject(createUserMessage({ content: [{ type: 'text', text: 'NEW HUMAN INPUT' }], source: { kind: 'user' } }))
  await assert.rejects(admitHandoff(target, 'HANDOFF CONTENT', 'source'), /did not admit/)
  assert.equal(calls.prepare, 0)
  assert.equal(calls.stream, 0)
  assert.deepEqual(target.session.deriveMessages(), [])
  assert.equal(target.inbox.nextTurn.some(m => m.source.kind === 'user' && m.content[0].text === 'NEW HUMAN INPUT'), true)
  assert.equal(target.session.snapshotEvents().at(-1).data.reason.kind, 'blocked')
})

installedTest('outer injector cannot revive an intentionally blocked import', { timeout: 15000 }, async t => {
  const { ctx, calls } = await fixture(t)
  const target = await ctx.agentLoop.create('outer-injector', { provider: 'contract-only', model: 'never-network' })
  target.ctx.on('agent/pre-step', async (_payload, next) => {
    const result = await next()
    if (result.kind === 'reject') return result
    return { ...result, messages: [...result.messages, createUserMessage({ content: [{ type: 'text', text: 'PLUGIN RUNTIME CONTEXT' }], source: { kind: 'runtime-context' } })] }
  })
  await admitHandoff(target, 'SAFE HANDOFF', 'source')
  assert.equal(calls.prepare, 0)
  assert.equal(calls.stream, 0)
  assert.equal(target.session.snapshotEvents().at(-1).data.reason.kind, 'blocked')
})

installedTest('stability: 100 real driver imports and continuations with zero initialization model calls', { timeout: 15000 }, async t => {
  const { ctx, calls } = await fixture(t)
  for (let i = 0; i < 100; i++) {
    const target = await ctx.agentLoop.create(`stability-target-${i}`, { provider: 'contract-only', model: 'never-network' })
    const before = calls.prepare
    await admitHandoff(target, `CONTEXT-${i}`, `source-${i}`)
    assert.equal(calls.prepare, before)
    assert.equal(target.session.snapshotEvents().reduce(applyMetadata, { blank: true, lastPromptAt: null }).blank, false)
    target.followup(createUserMessage({ content: [{ type: 'text', text: `NEXT-${i}` }], source: { kind: 'user' } }))
    await target.whenIdle()
    assert.equal(calls.prepare, before + 1)
    assert.ok(calls.requests.at(-1).messages.some(m => m.content[0]?.text === `CONTEXT-${i}`))
  }
  assert.deepEqual(calls.errors, [])
  assert.equal(calls.stream, 100)
})

for (const mode of ['in-history', undefined]) installedTest(`real driver model-free import and first normal request (${mode ?? 'head-only'})`, { timeout: 15000 }, async t => {
  const { ctx, calls } = await fixture(t, mode === undefined ? 'head-only' : mode)
  const target = await ctx.agentLoop.create('contract-target', { provider: 'contract-only', model: 'never-network' })
  target.inject(createUserMessage({ content: [{ type: 'text', text: 'directory changed' }], source: { kind: 'working-directory' } }))
  const id = await admitHandoff(target, 'HANDOFF CONTENT', 'source')
  assert.deepEqual(calls.errors, [])
  assert.equal(calls.prepare, 0)
  assert.equal(calls.stream, 0)
  assert.equal(calls.resolve, 1)
  assert.equal(calls.assemble, 1)
  assert.equal(calls.disposed, 1)
  const events = target.session.snapshotEvents()
  assert.equal(events.reduce(applyMetadata, { blank: true, lastPromptAt: null }).blank, false)
  assert.deepEqual(events.filter(e => e.type === 'turn/start').map(e => e.data.turn), [1])
  assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data), [{ turn: 1, reason: { kind: 'blocked' } }])
  // The initialization step is explicit and closed: system/user messages are
  // legal only inside an open turn and step, and turn/end needs no open step.
  assert.deepEqual(events.filter(e => /^step\//.test(e.type)).map(e => [e.type, e.data]),
    [['step/start', { turn: 1, step: 1 }], ['step/end', { turn: 1, step: 1 }]])
  assert.equal(events.some(e => /^(request\/|assistant\/)/.test(e.type)), false)
  assert.equal(events.some(e => e.data.turn === 0), false)
  // This is what a restart does; the in-memory Session cannot see the defect.
  assertRestorable(target.session)
  const head = events.find(e => e.type === 'system/message')
  assert.deepEqual(head.data.message.content, [])
  assert.equal(events.find(e => e.type === 'user/message' && e.data.source.kind === 'session-handoff').data.id, id)
  assert.equal(target.inbox.hasPending, false)
  assert.deepEqual(target.session.deriveMessages().map(m => m.role), ['user', 'user'])
  const restored = Session.fromRestore(target.id, JSON.parse(JSON.stringify(events)), JSON.parse(JSON.stringify(target.session.header)), 0, 'owned')
  assert.deepEqual(restored.deriveMessages(), target.session.deriveMessages())
  assert.equal(restored.surface.nodes.length, 3)
  target.followup(createUserMessage({ content: [{ type: 'text', text: 'NEXT USER' }], source: { kind: 'user' } }))
  await target.whenIdle()
  assert.deepEqual(calls.errors, [])
  assert.equal(calls.prepare, 1)
  assert.equal(calls.stream, 1)
  if (mode === 'in-history') {
    assert.deepEqual(calls.requests[0].messages.map(m => m.role), ['user', 'user', 'system', 'user'])
    assert.deepEqual(calls.requests[0].messages.map(m => m.content[0]?.text), ['directory changed', 'HANDOFF CONTENT', 'REAL NEXT SYSTEM', 'NEXT USER'])
  } else {
    assert.deepEqual(calls.requests[0].messages.map(m => m.role), ['system', 'user', 'user', 'user'])
    assert.deepEqual(calls.requests[0].messages.map(m => m.content[0]?.text), ['REAL NEXT SYSTEM', 'directory changed', 'HANDOFF CONTENT', 'NEXT USER'])
  }
  assert.deepEqual(target.session.snapshotEvents().filter(e => e.type === 'turn/start').map(e => e.data.turn), [1, 2])
  const update = target.session.snapshotEvents().filter(e => e.type === 'system/message').at(-1)
  assert.deepEqual(update.surfaceOp, mode === 'in-history' ? 'append' : { op: 'replace', startSeq: head.seq, endSeq: head.seq })
  assert.equal(update.data.turn, 2)
  assert.equal(update.data.step, 1)
  assertRestorable(target.session)
  await assertStoredLogReopens(t, target.session, target.id)
})

installedTest('v4 envelope sections and lineage survive stored-log reopen and unwrap across chained handoff', { timeout: 15000 }, async t => {
  const { ctx, calls } = await fixture(t)
  const target = await ctx.agentLoop.create('contract-chained', { provider: 'contract-only', model: 'never-network' })
  const env = buildHandoffEnvelope({
    sourceId: 'session-hop-1',
    lineage: ['session-hop-0'],
    summary: 'Milestone 1 done',
    recentTurn: '### user\n[{"type":"text","text":"verify restart"}]',
    sessionsRoot: '/dsh/sessions',
  })
  await admitHandoff(target, env, 'session-hop-1')
  assert.equal(calls.prepare, 0)
  assertRestorable(target.session)
  await assertStoredLogReopens(t, target.session, target.id)

  target.followup(createUserMessage({ content: [{ type: 'text', text: 'continue in hop 2' }], source: { kind: 'user' } }))
  await target.whenIdle()
  assertRestorable(target.session)
  await assertStoredLogReopens(t, target.session, target.id)

  const capturedNext = checkpointAndDelta(target.session)
  assert.equal(capturedNext.summary, 'Milestone 1 done')
  assert.deepEqual(capturedNext.lineage, ['session-hop-0', 'session-hop-1'])
  assert.match(capturedNext.delta, /verify restart/)
  assert.match(capturedNext.delta, /continue in hop 2/)
  assert.doesNotMatch(capturedNext.summary, /# Previous Session Handoff/)
})
