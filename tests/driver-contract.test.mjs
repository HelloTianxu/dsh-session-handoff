import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { admitHandoff } from '../index.js'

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
  assert.equal(target.session.snapshotEvents().at(-1).data.reason.kind, 'blocked')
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
  assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data), [{ turn: 1, reason: { kind: 'completed' } }])
  assert.equal(events.some(e => /^(step\/|request\/|assistant\/)/.test(e.type)), false)
  assert.equal(events.some(e => e.data.turn === 0), false)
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
})
