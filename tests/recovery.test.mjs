import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { recoverableCheckpoint, defaultWriteArchive, resolveDshHome } from '../lib/recovery.js'

const signal = () => new AbortController().signal
const source = { id: 'source-session' }
const small = { summary: 'existing summary', delta: 'new work' }
const largeEntries = Array.from({ length: 12 }, (_, i) => `### user\nturn-${i}-${'0123456789'.repeat(600)}`)
const large = { summary: 'original checkpoint', delta: largeEntries.join('\n\n'), entries: largeEntries }
const fail = error => async () => { throw error }
function writer() {
  const writes = []
  return { writes, writeArchive: async (payload, providedSignal) => {
    writes.push({ payload, signal: providedSignal }); return '/verified/archive.json'
  } }
}
const canonical = payload => `${JSON.stringify(payload)}\n`
const codeError = code => Object.assign(new Error(code), { code })
function memoryIO(payload, { existing, readError, mkdirError, writeError, verifyError, mismatch, afterRead, afterMkdir, afterWrite } = {}) {
  const calls = []
  let reads = 0
  return { calls, io: {
    async readFile(path, options) {
      calls.push(['read', path, options]); reads++
      if (reads === 1) {
        afterRead?.()
        if (readError) throw readError
        if (existing !== undefined) return existing
        throw codeError('ENOENT')
      }
      if (verifyError) throw verifyError
      return mismatch ? 'corrupt' : canonical(payload)
    },
    async mkdir(path, options) { calls.push(['mkdir', path, options]); afterMkdir?.(); if (mkdirError) throw mkdirError },
    async writeFile(path, content, options) { calls.push(['write', path, content, options]); afterWrite?.(); if (writeError) throw writeError },
  } }
}

test('default reducer handles small payload losslessly with no model or storage call', async () => {
  const result = await recoverableCheckpoint({}, source, signal(), small, { writeArchive: () => assert.fail('no archive') })
  assert.deepEqual(result, { ...small, degraded: false })
})

test('small boundary 16000 + 32000 still uses lossless inline fast path', async () => {
  const input = { summary: 's'.repeat(16000), delta: 'd'.repeat(32000) }
  assert.deepEqual(await recoverableCheckpoint({}, source, signal(), input), { ...input, degraded: false })
})

test('default large input never calls reducer, keeps message-aligned recent excerpt, and archives exact original strings', async () => {
  const w = writer(), parent = signal()
  const result = await recoverableCheckpoint({}, source, parent, { ...large, lineage: ['anc-1'] }, { ...w, reduce: () => assert.fail('no model') })
  assert.equal(result.degraded, true)
  assert.equal(result.reason, 'model-free bounded handoff')
  assert.equal(result.archive, '/verified/archive.json')
  assert.equal(result.summary, large.summary)
  assert.match(result.delta, /turn-11-/)
  assert.doesNotMatch(result.delta, /turn-0-/)
  assert.match(result.delta, /NOT all included in model context/)
  assert.match(result.delta, /No new model summary was completed/)
  assert.match(result.delta, /\/verified\/archive\.json/)
  assert.deepEqual(w.writes, [{
    payload: { version: 1, sourceSessionId: source.id, lineage: ['anc-1'], summary: large.summary, delta: large.delta },
    signal: parent,
  }])
})

test('tool-trimmed small payload archives rawDelta losslessly in both model-free and attemptSummary modes', async () => {
  const rawLog = 'RAW_TOOL_LOG_'.repeat(1000)
  const trimmedCaptured = {
    summary: 'checkpoint',
    delta: '### tool (c1)\n[{"type":"text","text":"trimmed"}]',
    rawDelta: `### tool (c1)\n[{"type":"text","text":${JSON.stringify(rawLog)}}]`,
    entries: ['### tool (c1)\n[{"type":"text","text":"trimmed"}]'],
    toolTrimmed: true,
  }
  // Model-free path archives rawDelta and marks reason
  const w1 = writer()
  const r1 = await recoverableCheckpoint({}, source, signal(), trimmedCaptured, w1)
  assert.equal(r1.degraded, true)
  assert.equal(r1.reason, 'oversized tool output archived model-free')
  assert.equal(w1.writes[0].payload.delta, trimmedCaptured.rawDelta)

  // Summarized path ALSO archives rawDelta and appends archive pointer note
  const w2 = writer()
  const r2 = await recoverableCheckpoint({}, source, signal(), trimmedCaptured, {
    ...w2,
    attemptSummary: true,
    reduce: async () => ({ summary: 'condensed', delta: '### user\nrecent' }),
  })
  assert.equal(r2.degraded, false)
  assert.equal(r2.archive, '/verified/archive.json')
  assert.match(r2.delta, /### user\nrecent/)
  assert.match(r2.delta, /Oversized tool outputs were middle-trimmed inline.*\/verified\/archive\.json/)
  assert.equal(w2.writes[0].payload.delta, trimmedCaptured.rawDelta)

  // Empty delta from reducer with toolTrimmed still gets note cleanly
  const w3 = writer()
  const r3 = await recoverableCheckpoint({}, source, signal(), trimmedCaptured, {
    ...w3,
    attemptSummary: true,
    reduce: async () => ({ summary: 'condensed', delta: '' }),
  })
  assert.match(r3.delta, /^\[Oversized tool outputs/)
})

for (const delta of ['', 'small delta', 'd'.repeat(24000)]) test(`large summary retains surrogate-safe last 12000; delta length ${delta.length} preserved`, async () => {
  const input = { summary: 'OLD HEAD🚀' + 's'.repeat(16001), delta }, w = writer()
  const r = await recoverableCheckpoint({}, source, signal(), input, w)
  assert.equal(r.degraded, true)
  assert.ok(r.summary.endsWith(input.summary.slice(-12000)))
  assert.doesNotMatch(r.summary, /OLD HEAD/)
  assert.match(r.summary, /Prior summary TRUNCATED/)
  assert.match(r.summary, /Full captured summary and delta archive/)
  assert.equal(w.writes[0].payload.summary, input.summary)
  if (delta) assert.ok(r.delta.endsWith(delta))
})

test('explicit attemptSummary delegates arguments (and optional config) and exposes successful checkpoint', async () => {
  const ctx = {}, parent = signal(), w = writer()
  const result = await recoverableCheckpoint(ctx, source, parent, large, {
    ...w,
    attemptSummary: true,
    reduce: async (...args) => {
      assert.deepEqual(args, [ctx, source, parent, { summary: large.summary, delta: large.delta, entries: large.entries }])
      return { summary: 'NEW', delta: 'RECENT' }
    },
  })
  assert.deepEqual(result, { summary: 'NEW', delta: 'RECENT', degraded: false })
  assert.deepEqual(w.writes, [])

  let receivedCfg
  await recoverableCheckpoint(ctx, source, parent, large, {
    ...w,
    attemptSummary: true,
    config: { summaryMaxTokens: 8192 },
    reduce: async (_c, _s, _p, _in, opts) => {
      receivedCfg = opts.config
      return { summary: 'NEW', delta: '' }
    },
  })
  assert.equal(receivedCfg.summaryMaxTokens, 8192)
})

for (const error of [new Error('timeout'), new DOMException('deadline', 'TimeoutError'), new Error('max-tokens'), new Error('missing finish'), new Error('network'), new DOMException('adapter canceled', 'AbortError'), 'plain failure', null, undefined]) test(`non-user reducer failure ${String(error)} degrades safely`, async () => {
  const w = writer()
  const r = await recoverableCheckpoint({}, source, signal(), large, { ...w, attemptSummary: true, reduce: fail(error) })
  assert.equal(r.degraded, true)
  assert.ok(r.reason.startsWith('summary unavailable: '))
  assert.equal(w.writes.length, 1)
  assert.equal(w.writes[0].payload.delta, large.delta)
})

test('small reducer failure also recovers without misrepresenting the old summary', async () => {
  const w = writer()
  const r = await recoverableCheckpoint({}, source, signal(), small, { ...w, reduce: fail(new Error('failed')) })
  assert.equal(r.summary, small.summary)
  assert.equal(r.degraded, true)
  assert.match(r.delta, /8 of 8 UTF-16 units/)
})

for (const result of [undefined, {}, { summary: 2, delta: '' }, { summary: '', delta: null }]) test(`invalid reducer result ${JSON.stringify(result)} must archive not report success`, async () => {
  const w = writer()
  const r = await recoverableCheckpoint({}, source, signal(), small, { ...w, reduce: async () => result })
  assert.equal(r.degraded, true)
  assert.match(r.reason, /invalid result/)
})

test('reducer mutations cannot alter the complete archived capture', async () => {
  const w = writer(), input = { summary: large.summary, delta: large.delta }
  await recoverableCheckpoint({}, source, signal(), input, { ...w, attemptSummary: true, reduce: async (_c, _s, _a, value) => {
    value.summary = 'modified'; input.delta = 'changed externally'; throw new Error('failed')
  } })
  assert.deepEqual(w.writes[0].payload, { version: 1, sourceSessionId: source.id, summary: large.summary, delta: large.delta })
})

for (const input of [undefined, {}, { summary: null, delta: '' }, { summary: '', delta: 1 }]) test(`invalid captured ${JSON.stringify(input)} fails before any recovery`, async () => {
  await assert.rejects(recoverableCheckpoint({}, source, signal(), input, { reduce: () => assert.fail(), writeArchive: () => assert.fail() }), /requires string/)
})

test('user abort before work never reduces or saves', async () => {
  const c = new AbortController(); c.abort(new Error('user cancelled'))
  await assert.rejects(recoverableCheckpoint({}, source, c.signal, large, { reduce: () => assert.fail(), writeArchive: () => assert.fail() }), /user cancelled/)
})

for (const throws of [true, false]) test(`user abort during reducer, throws=${throws}, never saves or succeeds`, async () => {
  const c = new AbortController(), w = writer()
  await assert.rejects(recoverableCheckpoint({}, source, c.signal, small, { ...w, reduce: async () => {
    c.abort(new Error('user cancelled')); if (throws) throw new Error('provider error'); return small
  } }), /user cancelled/)
  assert.deepEqual(w.writes, [])
})

test('abort during archive cannot report successful recovery', async () => {
  const c = new AbortController()
  await assert.rejects(recoverableCheckpoint({}, source, c.signal, large, { writeArchive: async () => {
    c.abort(new Error('user cancelled during write')); return '/verified/archive.json'
  } }), /user cancelled during write/)
})

for (const value of [undefined, '', 'relative.json', 42]) test(`bad archive reference ${value} fails closed`, async () => {
  await assert.rejects(recoverableCheckpoint({}, source, signal(), large, { writeArchive: async () => value }), /verified absolute path/)
})

test('archive storage errors propagate instead of successful degraded content', async () => {
  const error = new Error('disk full')
  await assert.rejects(recoverableCheckpoint({}, source, signal(), large, { writeArchive: fail(error) }), e => e === error)
})

for (const home of [null, '', '   ', 'relative']) test(`default archive home validation: ${String(home)}`, async () => {
  const previous = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    assert.throws(() => resolveDshHome(home), /absolute DSH_HOME/)
    await assert.rejects(defaultWriteArchive(small, signal(), { home }), /absolute DSH_HOME/)
  } finally {
    if (previous !== undefined) process.env.DSH_HOME = previous
  }
})

test('archive reads before writing, verifies result and creates private deterministic path', async () => {
  const m = memoryIO(small), parent = signal()
  const path = await defaultWriteArchive(small, parent, { home: '/dsh-home', io: m.io })
  const hash = createHash('sha256').update(canonical(small)).digest('hex')
  assert.equal(path, `/dsh-home/plugin-data/session-handoff/${hash}.json`)
  assert.deepEqual(m.calls.map(c => c[0]), ['read', 'mkdir', 'write', 'read'])
  assert.equal(m.calls[1][2].mode, 0o700)
  assert.equal(m.calls[2][3].mode, 0o600)
  assert.equal(m.calls[2][3].flag, 'wx')
  assert.equal(m.calls[2][3].signal, parent)
  assert.equal(m.calls[2][2], canonical(small))
})

test('pre-existing byte-identical archive reuses without mkdir or write', async () => {
  const m = memoryIO(small, { existing: canonical(small) })
  await defaultWriteArchive(small, signal(), { home: '/dsh-home', io: m.io })
  assert.deepEqual(m.calls.map(c => c[0]), ['read'])
})

for (const options of [{ existing: 'wrong' }, { mismatch: true }]) test(`mismatched bytes never get overwritten ${JSON.stringify(options)}`, async () => {
  const m = memoryIO(small, options)
  await assert.rejects(defaultWriteArchive(small, signal(), { home: '/dsh-home', io: m.io }), /verification failed/)
})

test('exclusive-create race EEXIST reuses only matching verified data', async () => {
  const m = memoryIO(small, { writeError: codeError('EEXIST') })
  await defaultWriteArchive(small, signal(), { home: '/dsh-home', io: m.io })
  assert.equal(m.calls.filter(c => c[0] === 'read').length, 2)
})

for (const field of ['readError', 'mkdirError', 'writeError', 'verifyError']) test(`archive ${field} propagates`, async () => {
  const failure = new Error(field), m = memoryIO(small, { [field]: failure })
  await assert.rejects(defaultWriteArchive(small, signal(), { home: '/dsh-home', io: m.io }), e => e === failure)
})

for (const phase of ['before', 'afterRead', 'afterMkdir', 'afterWrite']) test(`archive abort ${phase} has no successful result`, async () => {
  const c = new AbortController(), cancel = () => c.abort(new Error('user cancel'))
  const m = memoryIO(small, { [phase]: cancel })
  if (phase === 'before') cancel()
  await assert.rejects(defaultWriteArchive(small, c.signal, { home: '/dsh-home', io: m.io }), /user cancel/)
  if (phase === 'before' || phase === 'afterRead') assert.equal(m.calls.some(c => c[0] === 'write'), false)
})

for (const reason of [{ kind: 'max-tokens' }, { kind: 'error', failure: { message: 'provider timeout' } }, { kind: 'aborted', failure: { message: 'internal deadline' } }]) test(`real boundedCheckpoint failure ${reason.kind} is recoverable without real provider`, async () => {
  const w = writer(), calls = []
  const ctx = { llm: { async *stream(options) { calls.push(options); yield { type: 'finish', reason } } } }
  const modelSource = { ...source, model: { current: () => ({ provider: 'stub', model: 'stub' }) } }
  const r = await recoverableCheckpoint(ctx, modelSource, signal(), large, { ...w, attemptSummary: true })
  assert.equal(calls.length, 1)
  assert.equal(r.degraded, true)
  assert.equal(w.writes[0].payload.delta, large.delta)
})

test('missing Host DSH_HOME uses the default user directory with verified storage', async () => {
  const old = process.env.DSH_HOME
  delete process.env.DSH_HOME
  try {
    const { homedir } = await import('node:os')
    const m = memoryIO(small)
    const path = await defaultWriteArchive(small, signal(), { io: m.io })
    assert.ok(path.startsWith(join(homedir(), '.dsh', 'plugin-data', 'session-handoff')))
  } finally { if (old !== undefined) process.env.DSH_HOME = old }
})

test('real filesystem archive is idempotent, readable, exact and cleaned in finally', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'handoff-recovery-test-'))
  const absolute = resolve(root)
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = root
    const input = { summary: '第一份摘要 🚀', delta: '变更\n'.repeat(40000) }
    const result = await recoverableCheckpoint({}, source, signal(), input)
    const before = await fs.stat(result.archive)
    const again = await recoverableCheckpoint({}, source, signal(), input)
    assert.equal(again.archive, result.archive)
    assert.equal((await fs.stat(result.archive)).mtimeMs, before.mtimeMs)
    assert.deepEqual(JSON.parse(await fs.readFile(result.archive, 'utf8')), { version: 1, sourceSessionId: source.id, ...input })
    assert.deepEqual(await fs.readdir(join(root, 'plugin-data', 'session-handoff')), [result.archive.split('/').at(-1)])
    assert.equal((before.mode & 0o777), 0o600)
    await fs.writeFile(result.archive, 'corrupt')
    await assert.rejects(recoverableCheckpoint({}, source, signal(), input), /verification failed/)
    const blocked = join(root, 'not-a-directory'); await fs.writeFile(blocked, 'file')
    await assert.rejects(defaultWriteArchive(small, signal(), { home: blocked }))
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    assert.equal(resolve(root), absolute)
    assert.ok(absolute.startsWith(resolve(tmpdir()) + '/handoff-recovery-test-'))
    await fs.rm(absolute, { recursive: true, force: true })
    await assert.rejects(fs.stat(absolute), { code: 'ENOENT' })
  }
})
