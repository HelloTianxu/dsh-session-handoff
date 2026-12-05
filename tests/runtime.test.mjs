import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import {
  apply,
  admitHandoff,
  createHandoffHandler,
  locateSourceArchive,
  parseHandoffMode,
} from '../index.js'

if (!process.env.DSH_INSTALL_DIR) throw new Error('Use the installed Harness runtime; DSH_INSTALL_DIR is required (tests must not silently skip).')
const require = createRequire(`${process.env.DSH_INSTALL_DIR}/package.json`)
const { Session } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-session')).href)
const checkpoint = { id: 'checkpoint', role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'Saved checkpoint' }] }

const noopIo = { readdir: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }, stat: async () => { throw new Error('ENOENT') } }

export function fixture(options = {}) {
  const sourceSession = Session.create('source')
  if (!options.empty) sourceSession.append('user/message', checkpoint, { surfaceOp: 'append' })
  const targetSessions = []
  const makeTarget = (id = 'target') => {
    const targetSession = Session.create(id)
    targetSessions.push(targetSession)
    let hook, errorHook, drive, turns = 0
    const target = {
      id, status: knobs.busyTarget ? 'running' : 'idle', session: targetSession,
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
    return target
  }
  const calls = [], knobs = { ...options }
  const abort = new AbortController()
  let cwd = '/workspace'
  let latestTarget = makeTarget('target')
  const liveTargets = new Map([['target', latestTarget]])
  const source = { id: 'source', status: knobs.running ? 'running' : 'idle', session: sourceSession, model: { current: () => knobs.noModel ? undefined : { provider: 'fake', model: 'fake' } } }
  const workspace = { id: 'workspace-id', sessionIds: ['source'] }
  const ctx = {
    llm: knobs.llm ?? { stream: () => assert.fail('unexpected llm stream') },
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
      if (!liveTargets.has(request.sessionId)) {
        latestTarget = targetSessions.length === 1 && targetSessions[0].seq === 0
          ? latestTarget
          : makeTarget(request.sessionId)
        liveTargets.set(request.sessionId, latestTarget)
      }
      return { sessionId: request.sessionId }
    } },
    agents: { get: id => knobs.noTarget ? undefined : (liveTargets.get(id) ?? latestTarget) },
    sessions: { flush: async () => { calls.push(['flush']); if (knobs.flushHook) knobs.flushHook(); if (knobs.flushError) throw knobs.flushError } },
  }
  const handler = createHandoffHandler(ctx, options.config ?? {}, { io: options.io ?? noopIo })
  const invocation = { agent: source, rawInput: '', signal: abort.signal }
  return {
    source,
    get target() { return latestTarget },
    get targetSession() { return latestTarget.session },
    calls, ctx, handler, invocation, abort, knobs,
    run: (rawInput = invocation.rawInput) => handler({ ...invocation, rawInput }),
  }
}

test('parseHandoffMode accepts default, summarize, raw and rejects unknown flags', () => {
  assert.deepEqual(parseHandoffMode('', false), { ok: true, attemptSummary: false })
  assert.deepEqual(parseHandoffMode('   ', true), { ok: true, attemptSummary: true })
  assert.deepEqual(parseHandoffMode('summarize', false), { ok: true, attemptSummary: true })
  assert.deepEqual(parseHandoffMode('--summarize', false), { ok: true, attemptSummary: true })
  assert.deepEqual(parseHandoffMode('raw', true), { ok: true, attemptSummary: false })
  assert.deepEqual(parseHandoffMode('--no-summarize', true), { ok: true, attemptSummary: false })
  assert.deepEqual(parseHandoffMode('invalid', false), { ok: false, error: 'Usage: /handoff [summarize | raw]' })
})

test('locateSourceArchive finds physical v4 zstd archive safely without recursive walk', async t => {
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'handoff-sessions-root-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  await writeFile(join(root, 'plain-file'), 'ignore')
  await mkdir(join(root, 'ws-empty', 'other-session'), { recursive: true })
  const targetDir = join(root, 'ws-main', 'session-abc')
  await mkdir(targetDir, { recursive: true })
  const archiveFile = join(targetDir, 'session.v4.jsonl.zstd')
  await writeFile(archiveFile, 'zstd-bytes')

  assert.equal(await locateSourceArchive(root, 'session-abc'), archiveFile)
  assert.equal(await locateSourceArchive(root, 'missing-session'), undefined)
  for (const unsafe of [undefined, 'relative', '', '.', '..', 'a/b', 'a\\b']) {
    assert.equal(await locateSourceArchive(unsafe === 'relative' ? 'relative' : root, unsafe === 'relative' ? 'session-abc' : unsafe), undefined)
  }
})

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
  assert.equal(messages[0].source.version, 4)
  assert.ok(messages[0].source.sections)
  assert.deepEqual(messages[0].source.lineage, ['source'])
  assert.match(messages[0].content[0].text, /Saved checkpoint/)
  const events = f.targetSession.snapshotEvents()
  assert.equal(events[0].type, 'turn/start'); assert.equal(events[0].data.turn, 1)
  assert.equal(events.at(-1).data.reason.kind, 'blocked')
  assert.deepEqual(events.filter(e => /^step\//.test(e.type)).map(e => [e.type, e.data]),
    [['step/start', { turn: 1, step: 1 }], ['step/end', { turn: 1, step: 1 }]])
  const restored = Session.create('restore', JSON.parse(JSON.stringify(events)))
  assert.deepEqual(restored.deriveMessages(), messages)
  // Same source + mode is idempotent even after success; never another target/message.
  assert.deepEqual(await f.run(), result)
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1)
  assert.equal(f.calls.filter(c => c[0] === 'followup').length, 1)
})

test('completed handoff allows a subsequent fresh handoff when source continues working or switches mode', async () => {
  const f = fixture()
  const first = await f.run()
  assert.equal(first.kind, 'success')
  // User sends a new message in source after the first handoff completed
  f.source.session.append('user/message', { id: 'later-msg', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'follow-up in source' }] }, { surfaceOp: 'append' })
  const second = await f.run()
  assert.equal(second.kind, 'success')
  assert.notEqual(second.text, first.text)
  assert.match(f.targetSession.deriveMessages()[0].content[0].text, /follow-up in source/)
})

test('/handoff summarize invokes incremental LLM reduction while keeping recent turns verbatim', async () => {
  const llmRequests = []
  const f = fixture({
    llm: {
      async *stream(options) {
        llmRequests.push(options)
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Condensed milestone summary' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  })
  for (let i = 0; i < 8; i++) {
    f.source.session.append('user/message', {
      id: `m-${i}`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: `Turn-${i}: ${'detail '.repeat(1200)}` }],
    }, { surfaceOp: 'append' })
  }
  const result = await f.run('summarize')
  assert.equal(result.kind, 'success', result.text)
  assert.ok(llmRequests.length >= 1)
  assert.equal(llmRequests[0].maxTokens, 16384)
  const handoffText = f.targetSession.deriveMessages()[0].content[0].text
  assert.match(handoffText, /Condensed milestone summary/)
  assert.match(handoffText, /Turn-7:/)
})

test('invalid DSH_HOME environment falls back gracefully for non-archived sessionsRoot', async () => {
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = 'relative-invalid'
  try {
    const f = fixture()
    const res = await f.run()
    assert.equal(res.kind, 'success')
    assert.match(f.targetSession.deriveMessages()[0].content[0].text, /Session archive root: \(unavailable\)/)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
  }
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
  const f = fixture()
  assert.match((await f.run('bad-arg')).text, /Usage: \/handoff \[summarize \| raw\]/)
  let enteredCreate
  const createEntered = new Promise(resolve => { enteredCreate = resolve })
  let release
  f.knobs.createHook = () => {
    enteredCreate()
    return new Promise(resolve => { release = resolve })
  }
  const first = f.run()
  await createEntered
  assert.match((await f.run()).text, /already running/)
  f.abort.abort(); release(); assert.match((await first).text, /cancelled/)
  assert.equal(f.calls.filter(c => c[0] === 'create').length, 1)
  assert.equal(f.calls.some(c => c[0] === 'followup'), false)
  const pre = fixture(); pre.abort.abort(); assert.match((await pre.run()).text, /cancelled/); assert.deepEqual(pre.calls, [])
})

test('source drift after incomplete create is detected and target is named in error', async () => {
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

test('large real filesystem recovery creates a bounded target without any model call and cites source archive', async t => {
  const { mkdtemp, mkdir, readFile, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const home = await mkdtemp(join(tmpdir(), 'handoff-host-test-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => { if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome; await rm(home, { recursive: true }) })
  const srcDir = join(home, 'sessions', 'ws-slug', 'source')
  await mkdir(srcDir, { recursive: true })
  const physicalZstd = join(srcDir, 'session.v4.jsonl.zstd')
  await writeFile(physicalZstd, 'header-frame')

  const f = fixture({ io: await import('node:fs/promises') })
  const delta = 'UNCOMPRESSED-MARKER '.repeat(50000)
  f.source.session.append('user/message', { ...checkpoint, id: 'big', source: { kind: 'user' }, content: [{ type: 'text', text: delta }] }, { surfaceOp: 'append' })
  f.ctx.llm = { stream: () => assert.fail('default handoff must not call a model') }
  assert.equal((await f.run()).kind, 'success')
  const text = f.targetSession.deriveMessages()[0].content[0].text
  assert.ok(text.length < 45000)
  assert.ok(text.includes(`Source archive: ${physicalZstd}`))
  const path = JSON.parse(/Full captured summary and delta archive: ("[^"]+")/.exec(text)[1])
  const archived = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(archived.delta.includes(delta))
  assert.match(text, /NOT all included in model context/)
})

test('plugin registration validates config eagerly and registers handoff command', () => {
  const f = fixture()
  assert.throws(() => apply(f.ctx, { unknownOption: true }), /Unknown session-handoff config/)
  apply(f.ctx, { summarize: false })
  const command = f.calls[0][1]
  assert.equal(command.name, 'handoff')
  assert.equal(command.recordInput, false)
  assert.equal(typeof command.handler, 'function')
})
