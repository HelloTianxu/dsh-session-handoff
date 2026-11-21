import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { apply, createHandoffHandler, admitHandoff } from '../index.js'

if (!process.env.DSH_INSTALL_DIR) throw new Error('Use the installed Harness runtime; DSH_INSTALL_DIR is required (tests must not silently skip).')
const require = createRequire(`${process.env.DSH_INSTALL_DIR}/package.json`)
const { Session } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
const checkpoint = { id: 'checkpoint', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'Saved checkpoint' }] }

export function fixture(options = {}) {
  const sourceSession = Session.create('source')
  if (!options.empty) sourceSession.append('user/message', checkpoint, { surfaceOp: 'append' })
  const targetSession = Session.create('target')
  const calls = [], knobs = { ...options }
  const abort = new AbortController()
  let hook, errorHook, drive, cwd = '/workspace', turns = 0
  const target = {
    id: 'target', status: 'idle', session: targetSession,
    model: { select: selection => calls.push(['model', selection]) },
    cancel: () => calls.push(['cancel']),
    ctx: { on: (name, callback) => {
      if (name === 'agent/error') { errorHook = callback; return () => { errorHook = undefined } }
      assert.equal(name, 'agent/pre-step'); hook = callback; return () => { hook = undefined; calls.push(['dispose']) }
    } },
    inbox: { append: (queue, input) => calls.push(['requeue', queue, input]) },
    followup(input) {
      calls.push(['followup'])
      if (knobs.followupError) throw knobs.followupError
      drive = Promise.resolve().then(async () => {
        // Protocol fake for host orchestration; separate driver-contract tests
        // execute the actual installed AgentLoop (not this fake).
        if (knobs.beforeAdmission) knobs.beforeAdmission()
        const turn = ++turns
        targetSession.append('turn/start', { turn })
        const payload = { agent: knobs.wrongAgent ? {} : target, messages: knobs.wrongMessage ? [] : [input], turn, step: 1 }
        const decision = hook(payload)
        if (knobs.driverError) errorHook({ error: knobs.driverError })
        assert.ok(['enter', 'reject'].includes(decision.kind))
        if (decision.kind === 'enter') assert.deepEqual(decision.messages, [])
        targetSession.append('turn/end', { turn, reason: { kind: decision.kind === 'enter' ? 'completed' : 'blocked' } })
      })
    },
    whenIdle: async () => { await drive },
  }
  const source = { id: 'source', status: knobs.running ? 'running' : 'idle', session: sourceSession, model: { current: () => knobs.noModel ? undefined : { provider: 'fake', model: 'fake' } } }
  const workspace = { id: 'workspace-id', sessionIds: ['source'] }
  const ctx = {
    effect: callback => callback(),
    commands: { register: command => { calls.push(['register', command]); return () => {} } },
    workingDirectory: {
      get: session => session === sourceSession ? (knobs.sameCwd ? '/workspace' : '/workspace/worktree') : cwd,
      set: async (_target, value) => { calls.push(['cwd', value]); if (knobs.cwdError) throw knobs.cwdError; cwd = value },
    },
    get: name => knobs.noServices ? undefined : name === 'agentPresets' ? { presetForSession: () => knobs.nullPreset ? null : 'standard' } : name === 'workspaceRegistry' ? { list: () => knobs.noWorkspace ? [] : [workspace] } : undefined,
    sessionController: { create: async request => {
      calls.push(['create', request]); if (knobs.createHook) await knobs.createHook()
      if (knobs.createError) throw knobs.createError
      return { sessionId: request.sessionId }
    } },
    agents: { get: () => knobs.noTarget ? undefined : target },
    sessions: { flush: async () => { calls.push(['flush']); if (knobs.flushHook) knobs.flushHook(); if (knobs.flushError) throw knobs.flushError } },
  }
  const handler = createHandoffHandler(ctx)
  const invocation = { agent: source, rawInput: '', signal: abort.signal }
  return { source, target, targetSession, calls, ctx, handler, invocation, abort, knobs, run: () => handler(invocation) }
}

test('worktree belongs to source workspace while effective cwd stays worktree; restored history is identical', async () => {
  const f = fixture()
  const result = await f.run()
  assert.equal(result.kind, 'success', result.text)
  const request = f.calls.find(c => c[0] === 'create')[1]
  assert.equal(request.workspaceId, 'workspace-id'); assert.equal(request.cwd, undefined)
  assert.equal(request.agentPreset, 'standard')
  assert.deepEqual(f.calls.find(c => c[0] === 'cwd'), ['cwd', '/workspace/worktree'])
  const messages = f.targetSession.deriveMessages()
  assert.equal(messages.length, 1); assert.equal(messages[0].role, 'user')
  assert.equal(messages[0].source.kind, 'session-handoff')
  assert.match(messages[0].content[0].text, /Saved checkpoint/)
  const events = f.targetSession.snapshotEvents()
  assert.equal(events[0].type, 'turn/start'); assert.equal(events[0].data.turn, 1)
  assert.equal(events.at(-1).data.reason.kind, 'blocked')
  // The fake driver mirrors the real reject path: no driver step is opened, so
  // the plugin brackets its own messages in one closed initialization step.
  assert.deepEqual(events.filter(e => /^step\//.test(e.type)).map(e => [e.type, e.data]),
    [['step/start', { turn: 1, step: 1 }], ['step/end', { turn: 1, step: 1 }]])
  const restored = Session.create('restore', JSON.parse(JSON.stringify(events)))
  assert.deepEqual(restored.deriveMessages(), messages)
  // Same source is idempotent even after success; never another target/message.
  assert.deepEqual(await f.run(), result)
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1)
  assert.equal(f.calls.filter(c => c[0] === 'followup').length, 1)
})

test('same root cwd requires no directory mutation, null preset stays omitted', async () => {
  const f = fixture({ sameCwd: true, nullPreset: true })
  assert.equal((await f.run()).kind, 'success')
  assert.equal(f.calls.some(c => c[0] === 'cwd'), false)
  assert.equal('agentPreset' in f.calls[0][1], false)
})

test('missing optional services uses cwd and no preset', async () => {
  const f = fixture({ noServices: true })
  assert.equal((await f.run()).kind, 'success')
  assert.equal(f.calls[0][1].cwd, '/workspace/worktree')
  assert.equal('workspaceId' in f.calls[0][1], false)
})

test('unmatched workspace uses cwd', async () => {
  const f = fixture({ noWorkspace: true }); assert.equal((await f.run()).kind, 'success')
  assert.equal(f.calls[0][1].cwd, '/workspace/worktree')
})

for (const [title, options, pattern] of [
  ['running source', { running: true }, /idle/],
  ['empty history', { empty: true }, /No conversation/],
  ['no model', { noModel: true }, /No model/],
]) test(`${title} rejects without creating any target`, async () => {
  const f = fixture(options); const r = await f.run()
  assert.equal(r.kind, 'error'); assert.match(r.text, pattern); assert.equal(f.calls.length, 0)
})

test('arguments, cancellation, and overlapping operation fail closed', async () => {
  const f = fixture(); f.invocation.rawInput = 'argument'
  assert.match((await f.run()).text, /Usage/); f.invocation.rawInput = ''
  let release; f.knobs.createHook = () => new Promise(resolve => { release = resolve })
  const first = f.run(); await Promise.resolve(); await Promise.resolve()
  assert.match((await f.run()).text, /already running/)
  f.abort.abort(); release(); assert.match((await first).text, /cancelled/)
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1)
  assert.equal(f.calls.some(c => c[0] === 'followup'), false)
  const pre = fixture(); pre.abort.abort(); assert.match((await pre.run()).text, /cancelled/); assert.deepEqual(pre.calls, [])
})

test('source drift after create is detected and target is named in error', async () => {
  const f = fixture(); f.knobs.createHook = () => f.source.session.append('turn/start', { turn: 1 })
  assert.match((await f.run()).text, /changed.*Target:/)
  assert.equal(f.calls.some(c => c[0] === 'followup'), false)
  f.knobs.createHook = undefined
  f.source.session.append('user/message', { ...checkpoint, id: 'new', content: [{ type: 'text', text: 'new' }] }, { surfaceOp: 'append' })
  assert.match((await f.run()).text, /previous target.*different source/)
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1)
})

test('source starting during creation rejects', async () => {
  const f = fixture(); f.knobs.createHook = () => { f.source.status = 'running' }
  assert.match((await f.run()).text, /must be idle/)
})

test('named create response loss retries the same identity', async () => {
  const f = fixture({ createError: new Error('response lost') })
  assert.match((await f.run()).text, /response lost/)
  f.knobs.createError = undefined
  assert.equal((await f.run()).kind, 'success')
  assert.equal(f.calls.filter(c => c[0] === 'create')[0][1].sessionId, f.calls.filter(c => c[0] === 'create')[1][1].sessionId)
})

test('missing live target and busy target reject without admission', async () => {
  const f = fixture({ noTarget: true }); assert.match((await f.run()).text, /no live Agent/)
  f.knobs.noTarget = false; f.target.status = 'running'; assert.match((await f.run()).text, /target Session is busy/)
  assert.equal(f.calls.some(c => c[0] === 'followup'), false)
})

test('cwd failure retries without creating another target', async () => {
  const f = fixture({ cwdError: 'directory unavailable' })
  assert.match((await f.run()).text, /directory unavailable/)
  f.knobs.cwdError = undefined; assert.equal((await f.run()).kind, 'success')
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1)
})

test('flush failure retries same message without duplicate history', async () => {
  const f = fixture({ flushError: new Error('disk unavailable') })
  assert.match((await f.run()).text, /disk unavailable.*no navigation/)
  f.knobs.flushError = undefined; assert.equal((await f.run()).kind, 'success')
  assert.equal(f.calls.filter(c => c[0] === 'followup').length, 1)
  assert.equal(f.targetSession.deriveMessages().length, 1)
})

for (const corruption of ['missing', 'role', 'source', 'content']) test(`verification rejects ${corruption} handoff after flush`, async () => {
  const f = fixture(); const original = f.targetSession.deriveMessages.bind(f.targetSession)
  f.knobs.flushHook = () => { f.targetSession.deriveMessages = () => {
    const messages = structuredClone(original())
    if (corruption === 'missing') return []
    if (corruption === 'role') messages[0].role = 'assistant'
    if (corruption === 'source') messages[0].source.kind = 'other'
    if (corruption === 'content') messages[0].content[0].text = 'wrong'
    return messages
  } }
  assert.match((await f.run()).text, /exact committed handoff/)
})

for (const mode of ['wrongAgent', 'wrongMessage']) test(`${mode} gate refuses without model permission`, async () => {
  const f = fixture({ [mode]: true })
  assert.match((await f.run()).text, /did not admit/)
  assert.equal(f.targetSession.deriveMessages().length, 0)
  assert.equal(f.calls.filter(c => c[0] === 'dispose').length, 1)
  assert.match((await f.run()).text, /previously failed/)
})

test('throwing followup always disposes gate', async () => {
  const f = fixture({ followupError: new Error('inbox unavailable') })
  await assert.rejects(admitHandoff(f.target, 'text', 'source'), /inbox unavailable/)
  assert.equal(f.calls.at(-1)[0], 'dispose')
})

test('cancellation or drift during flush never publishes success', async () => {
  const f = fixture(); f.knobs.flushHook = () => f.abort.abort()
  assert.match((await f.run()).text, /cancelled/)
  const g = fixture(); g.knobs.flushHook = () => g.source.session.append('turn/start', { turn: 1 })
  assert.match((await g.run()).text, /changed/)
})

test('initialization cancellation and deadline cancel the driver and never publish success', async () => {
  for (const which of ['signal', 'deadline']) {
    const f = fixture()
    const controller = new AbortController()
    f.knobs.beforeAdmission = () => controller.abort(new Error('initialization stopped'))
    await assert.rejects(admitHandoff(f.target, 'context', 'source', { [which]: controller.signal }), /initialization stopped/)
    assert.equal(f.calls.filter(c => c[0] === 'cancel').length, 1)
    assert.equal(f.calls.filter(c => c[0] === 'dispose').length, 1)
  }
})

test('driver error after history admission never reports successful initialization', async () => {
  const f = fixture({ driverError: new Error('turn end could not persist') })
  assert.match((await f.run()).text, /turn end could not persist/)
})

test('large real filesystem recovery creates a bounded target without any model call', async t => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'handoff-host-test-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; await rm(home, { recursive: true }) })
  const f = fixture()
  const delta = 'UNCOMPRESSED-MARKER '.repeat(50000)
  f.source.session.append('user/message', { ...checkpoint, id: 'big', source: { kind: 'user' }, content: [{ type: 'text', text: delta }] }, { surfaceOp: 'append' })
  f.ctx.llm = { stream: () => assert.fail('default handoff must not call a model') }
  assert.equal((await f.run()).kind, 'success')
  const text = f.targetSession.deriveMessages()[0].content[0].text
  assert.ok(text.length < 45000)
  const path = JSON.parse(/Full captured summary and delta archive: ("[^"]+")/.exec(text)[1])
  const archived = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(archived.delta.includes(delta))
  assert.match(text, /NOT all included in model context/)
})

test('plugin registration owns a fresh handler', () => {
  const f = fixture(); apply(f.ctx)
  const command = f.calls[0][1]
  assert.equal(command.name, 'handoff'); assert.equal(command.recordInput, false); assert.equal(typeof command.handler, 'function')
})
