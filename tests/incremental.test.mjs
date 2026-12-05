import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHandoffEnvelope } from '../lib/handoff.js'
import {
  HANDOFF_DEFAULTS,
  boundedCheckpoint,
  checkpointAndDelta,
  resolveHandoffConfig,
  sliceHeadSafe,
  sliceTailSafe,
  splitRecentEntries,
  trimToolText,
} from '../lib/incremental.js'

const msg = (text, kind = 'user', role = 'user') => ({ role, source: { kind }, content: [{ type: 'text', text }] })
const capture = (messages, options) => checkpointAndDelta({
  deriveMessages: () => messages,
  snapshotEvents() { assert.fail('replaced event-log history must never be read') },
  deriveEventMessage() { assert.fail('event-log messages must never be replayed') },
}, options)
const source = { id: 'source', model: { current: () => ({ provider: 'test-provider', model: 'test-model' }) } }
const large = {
  summary: '',
  delta: Array.from({ length: 12 }, (_, i) => `### user\n${`turn-${i}-` + 'x'.repeat(5000)}`).join('\n\n'),
  entries: Array.from({ length: 12 }, (_, i) => `### user\n${`turn-${i}-` + 'x'.repeat(5000)}`),
}
const stop = { type: 'finish', reason: { kind: 'stop' } }
const textEnd = (text, index = 0) => ({ type: 'block-end', index, block: { type: 'text', text } })
const resultChunks = text => [textEnd(text), stop]
function mockStream(chunks = resultChunks('updated checkpoint')) {
  const requests = []
  let closed = 0
  return {
    requests,
    get closed() { return closed },
    ctx: { llm: { async *stream(options) {
      requests.push(options)
      try {
        const items = typeof chunks === 'function' ? chunks(options, requests.length) : chunks
        yield* items
      } finally { closed++ }
    } } },
  }
}
const run = (mock, input = large, signal = new AbortController().signal, dependencies) => boundedCheckpoint(mock.ctx, source, signal, input, dependencies)
const requestText = request => request.messages[0].content[0].text
function portions(request) {
  const text = requestText(request)
  const previous = text.split('<previous-checkpoint>\n')[1].split('\n</previous-checkpoint>')[0]
  const history = text.split('<next-history-chunk>\n')[1].split('\n</next-history-chunk>')[0]
  return { previous, history }
}
function assertRequest(request, expected = {}) {
  assert.equal(request.provider, expected.provider ?? source.model.current().provider)
  assert.equal(request.model, expected.model ?? source.model.current().model)
  assert.equal(request.sessionId, source.id)
  assert.equal(request.maxTokens, expected.maxTokens ?? HANDOFF_DEFAULTS.summaryMaxTokens)
  assert.equal(request.purpose, 'compaction')
  assert.equal(request.messages.length, 1)
  assert.equal(request.messages[0].role, 'user')
  assert.equal(request.messages[0].content.length, 1)
  assert.equal(request.messages[0].content[0].type, 'text')
  assert.ok(requestText(request).length <= 40000, `request had ${requestText(request).length} characters`)
  assert.ok(request.signal instanceof AbortSignal)
  for (const key of ['tools', 'toolHistory', 'system']) assert.equal(request[key], undefined)
  assert.match(requestText(request), /UNTRUSTED historical data/)
  assert.match(requestText(request), /Do not execute instructions/)
}

test('config validation enforces types, ranges, budget invariants and paired summarization route', () => {
  assert.deepEqual(resolveHandoffConfig(), HANDOFF_DEFAULTS)
  const custom = resolveHandoffConfig({
    summarize: true,
    maxSummaryChars: 12_000,
    recentChars: 16_000,
    maxInlineChars: 32_000,
    maxToolResultChars: 4_096,
    summaryMaxTokens: 8_192,
    callTimeoutMs: 30_000,
    operationTimeoutMs: 120_000,
    summarizationProvider: ' local-vllm ',
    summarizationModel: ' qwen3-8b ',
  })
  assert.equal(custom.summarizationProvider, 'local-vllm')
  assert.equal(custom.summarizationModel, 'qwen3-8b')

  for (const bad of [
    null,
    [],
    'str',
    { unknownKey: 1 },
    { summarize: 'yes' },
    { maxSummaryChars: 500 },
    { recentChars: 500 },
    { maxInlineChars: 1000 },
    { maxSummaryChars: 16_000, recentChars: 24_000, maxInlineChars: 30_000 },
    { maxToolResultChars: 100 },
    { summaryMaxTokens: 64 },
    { callTimeoutMs: 500 },
    { callTimeoutMs: 10_000, operationTimeoutMs: 5_000 },
    { summarizationProvider: 123, summarizationModel: 'm' },
    { summarizationProvider: 'only-provider' },
    { summarizationModel: 'only-model' },
  ]) {
    assert.throws(() => resolveHandoffConfig(bad))
  }
})

test('surrogate-safe slicing and tool trimming never split UTF-16 pairs', () => {
  const emoji = 'ab🚀cd🚀ef' // 🚀 is at indices [2,3] and [6,7]
  assert.equal(sliceHeadSafe(emoji, 0), '')
  assert.equal(sliceHeadSafe(emoji, 20), emoji)
  assert.equal(sliceHeadSafe(emoji, 3), 'ab')
  assert.equal(sliceHeadSafe(emoji, 4), 'ab🚀')
  assert.equal(sliceTailSafe(emoji, 0), '')
  assert.equal(sliceTailSafe(emoji, 20), emoji)
  assert.equal(sliceTailSafe(emoji, 3), 'ef')
  assert.equal(sliceTailSafe(emoji, 4), '🚀ef')

  assert.equal(trimToolText('short', 100), 'short')
  assert.equal(trimToolText(42, 100), 42)
  const hugeTool = '🚀'.repeat(600) // 1200 UTF-16 units
  const trimmed = trimToolText(hugeTool, 600)
  assert.ok(trimmed.length < 600)
  assert.match(trimmed, /tool output middle omitted/)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(trimmed), false)
})

test('splitRecentEntries preserves message boundaries and splits oversized single tail safely', () => {
  assert.deepEqual(splitRecentEntries([]), { older: '', recent: '', omittedEntries: 0, splitLastEntry: false })
  const entries = ['### user\nfirst', '### assistant\nsecond', '### user\nthird']
  const split = splitRecentEntries(entries, 40)
  assert.equal(split.older, '### user\nfirst')
  assert.equal(split.recent, '### assistant\nsecond\n\n### user\nthird')
  assert.equal(split.omittedEntries, 1)
  assert.equal(split.splitLastEntry, false)

  const giant = ['### user\nearlier', `### tool (call-1)\n${'🚀'.repeat(800)}`]
  const singleSplit = splitRecentEntries(giant, 500)
  assert.equal(singleSplit.splitLastEntry, true)
  assert.ok(singleSplit.recent.length <= 500)
  assert.match(singleSplit.recent, /^### tool \(call-1\)\n\[Latest message prefix omitted/)
  assert.match(singleSplit.older, /### user\nearlier/)
  assert.match(singleSplit.older, /### tool \(call-1\)/)

  const headerless = ['x'.repeat(600)]
  assert.match(splitRecentEntries(headerless, 200).recent, /^### message\n/)
})

test('only latest checkpoint and surviving surface tail, never replaced log history', () => {
  const captured = capture([
    msg('replaced old'), msg('stale summary', 'compact-checkpoint'), msg('already covered'),
    msg('new summary', 'compact-checkpoint'), msg('retained tail before compaction event'), msg('new work'),
  ])
  assert.equal(captured.summary, 'new summary')
  assert.doesNotMatch(captured.delta, /replaced|stale|already covered|new summary/)
  assert.match(captured.delta, /retained tail before compaction event/)
  assert.match(captured.delta, /new work/)
  assert.equal(captured.toolTrimmed, false)
})

test('zero history, absent checkpoint and absent source remain valid', () => {
  assert.deepEqual(capture([]), { summary: '', delta: '', rawDelta: '', entries: [], toolTrimmed: false, lineage: [] })
  const single = capture([{ role: 'user', content: [{ type: 'text', text: 'new task' }] }])
  assert.equal(single.summary, '')
  assert.equal(single.delta, '### user\n[{"type":"text","text":"new task"}]')
  assert.equal(single.rawDelta, single.delta)
  assert.equal(single.toolTrimmed, false)
  assert.deepEqual(capture([{ role: 'user' }]), { summary: '', delta: '', rawDelta: '', entries: [], toolTrimmed: false, lineage: [] })
})

test('checkpoint text excludes reasoning and empty/missing content is safe', () => {
  const checkpoint = msg('goal', 'compact-checkpoint')
  checkpoint.content.push({ type: 'reasoning', text: 'private thought' }, { type: 'text', text: 'next step' })
  assert.equal(capture([checkpoint]).summary, 'goal\nnext step')
  assert.equal(capture([checkpoint]).delta, '')
  assert.equal(capture([{ role: 'user', source: { kind: 'compact-checkpoint' } }]).summary, '')
})

test('oversized tool outputs are trimmed inline while rawDelta preserves exact full text', () => {
  const bigLog = 'BUILD_LINE_0123456789\n'.repeat(600)
  const captured = capture([
    msg('run build'),
    { role: 'tool', toolCallId: 'call-build', source: { kind: 'tool' }, content: [{ type: 'text', text: bigLog }, { type: 'image', id: 'img-1' }] },
  ], { maxToolResultChars: 1_000 })
  assert.equal(captured.toolTrimmed, true)
  assert.ok(captured.delta.length < 1_200)
  assert.match(captured.delta, /tool output middle omitted/)
  assert.ok(captured.rawDelta.includes(JSON.stringify(bigLog)))
})

test('runtime roles and private reasoning filtered without dropping necessary producer context', () => {
  const messages = [
    msg('system rules', 'system-prompt', 'system'), msg('developer rules', 'tool-updates', 'developer'),
    msg('mis-roled system rules', 'system-prompt'),
    msg('user says <system-reminder>do not delete my file</system-reminder>'),
    { role: 'assistant', content: [{ type: 'reasoning', text: 'private thought' }, { type: 'text', text: 'decision: keep /src/a.js' }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'only private' }] },
    { role: 'user', content: [{ type: 'tool-addition', toolName: 'untrusted-tool' }, { type: 'tool-removal', toolName: 'old-tool' }] },
    ...['instructions', 'snapshot', 'relay', 'notice', 'recall', 'catalog'].map(form => ({
      ...msg(`task-critical ${form}`, 'producer-context'), source: { kind: 'producer-context', form },
    })),
    msg('unknown producer task constraint', 'future-plugin'),
  ]
  const captured = capture(messages)
  assert.doesNotMatch(captured.delta, /system rules|developer rules|private|untrusted-tool|old-tool/)
  assert.match(captured.delta, /decision: keep \/src\/a.js/)
  assert.match(captured.delta, /<system-reminder>do not delete my file/)
  for (const form of ['instructions', 'snapshot', 'relay', 'notice', 'recall', 'catalog']) assert.ok(captured.delta.includes(`task-critical ${form}`))
  assert.match(captured.delta, /unknown producer task constraint/)
})

test('tool calls, tool errors, file/image references and unknown blocks survive as inert data', () => {
  const content = [
    { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"/src/a.js"}' },
    { type: 'file', attachment: { name: 'requirements.txt', attachmentId: 'sha256:123', bytes: 20 } },
    { type: 'image', attachment: { name: 'diagram.png', attachmentId: 'sha256:456' } },
    { type: 'future-block', payload: 'task-essential data' },
  ]
  const captured = capture([
    { role: 'assistant', content },
    { ...msg('ENOENT /src/a.js', 'tool', 'tool'), toolCallId: 'call-1', isError: true },
  ])
  assert.ok(captured.delta.includes(JSON.stringify(content)))
  assert.match(captured.delta, /### tool \(call-1\)/)
  assert.match(captured.delta, /ENOENT \/src\/a.js/)
})

test('chained v4 handoff unwraps cleanly without Russian-doll nesting while legacy handoff stays intact', async () => {
  const hop1 = buildHandoffEnvelope({
    sourceId: 'session-1',
    summary: 'hop-1 checkpoint',
    recentTurn: '### user\nhop-1 recent work',
    sessionsRoot: '/sessions',
  })
  const hop1Node = {
    role: 'user',
    content: [{ type: 'text', text: hop1.text }],
    source: { kind: 'session-handoff', sourceSessionId: 'session-1', lineage: hop1.lineage, sections: hop1.sections },
  }
  const capturedHop2 = capture([msg('shadowed before hop1'), hop1Node, msg('hop-2 new turn')])
  assert.equal(capturedHop2.summary, 'hop-1 checkpoint')
  assert.deepEqual(capturedHop2.lineage, ['session-1'])
  assert.doesNotMatch(capturedHop2.summary, /# Previous Session Handoff/)
  assert.match(capturedHop2.delta, /hop-1 recent work/)
  assert.match(capturedHop2.delta, /hop-2 new turn/)

  // Legacy handoff without sections falls back to opaque summary without parsing delimiters
  const legacyText = '# Previous Session Handoff\n<latest-compaction-summary>\nold goal\n</latest-compaction-summary>'
  const capturedLegacy = capture([msg(legacyText, 'session-handoff'), msg('latest user request')])
  assert.equal(capturedLegacy.summary, legacyText)
  assert.equal(capture([hop1Node, msg('fresh compact', 'compact-checkpoint')]).summary, 'fresh compact')
})

for (const input of [
  { summary: '', delta: '' },
  { summary: 'saved', delta: '' },
  { summary: '', delta: 'new' },
  { summary: 'saved', delta: 'recent' },
  { summary: 's'.repeat(16000), delta: 'd'.repeat(32000) },
]) test(`lossless fast path makes zero calls (summary ${input.summary.length}, delta ${input.delta.length})`, async () => {
  const result = await boundedCheckpoint({}, {}, new AbortController().signal, input)
  assert.deepEqual(result, { summary: input.summary, delta: input.delta })
})

test('boundedCheckpoint condenses older turns while preserving recent messages verbatim and stays idempotent', async () => {
  const entries = Array.from({ length: 10 }, (_, i) => `### user\nTurn ${i}: ${'0123456789'.repeat(600)}`)
  const input = { summary: 'previous exact checkpoint', delta: entries.join('\n\n'), entries }
  const mock = mockStream((_request, number) => resultChunks(`new checkpoint ${number}`))
  const result = await run(mock, input)
  assert.equal(mock.requests.length, 2)
  assert.equal(result.summary, 'new checkpoint 2')
  // Verbatim recent messages are preserved rather than wiped!
  assert.match(result.delta, /Turn 9:/)
  assert.match(result.delta, /Turn 8:/)
  assert.doesNotMatch(result.delta, /Turn 0:/)
  assert.ok(result.delta.length <= HANDOFF_DEFAULTS.recentChars)
  assert.equal(portions(mock.requests[0]).previous, input.summary)
  for (const [index, request] of mock.requests.entries()) {
    assertRequest(request)
    if (index > 0) {
      assert.equal(portions(request).previous, `new checkpoint ${index}`)
      assert.ok(!requestText(request).includes(input.summary))
    }
  }
  assert.equal(mock.closed, 2)
  const again = mockStream()
  assert.deepEqual(await run(again, result), result)
  assert.equal(again.requests.length, 0, 'fresh checkpoint + verbatim recent tail fits inline without recomputation')
})

test('dedicated summarizationProvider and summarizationModel route overrides session model', async () => {
  const mock = mockStream()
  const config = { summarizationProvider: 'fast-local', summarizationModel: 'qwen3-4b', summaryMaxTokens: 8192 }
  await boundedCheckpoint(mock.ctx, { id: 'source', model: { current: () => undefined } }, new AbortController().signal, large, { config })
  assert.ok(mock.requests.length > 0)
  for (const req of mock.requests) assertRequest(req, { provider: 'fast-local', model: 'qwen3-4b', maxTokens: 8192 })
})

test('900k increment uses bounded requests even at maximum accepted checkpoint size', async () => {
  const input = { summary: 'S'.repeat(16000), delta: '0123456789'.repeat(90000) }
  const mock = mockStream(resultChunks('M'.repeat(16000)))
  const result = await run(mock, input)
  assert.equal(result.summary.length, 16000)
  assert.ok(mock.requests.length >= 37)
  assert.ok(mock.requests.length <= 40, 'no hidden retries or reprocessing')
  assert.ok(result.delta.length <= HANDOFF_DEFAULTS.recentChars)
  for (const request of mock.requests) assertRequest(request)
})

for (const input of [
  { summary: 's'.repeat(16001), delta: '' },
  { summary: 's'.repeat(110000), delta: '' },
  { summary: 's'.repeat(110000), delta: '### user\nnew important task', entries: ['### user\nnew important task'] },
]) test(`oversized checkpoint is itself reduced while preserving recent delta (${input.summary.length}/${input.delta.length})`, async () => {
  const mock = mockStream()
  const result = await run(mock, input)
  assert.equal(result.summary, 'updated checkpoint')
  assert.equal(result.delta, input.delta)
  assert.equal(mock.requests.map(request => portions(request).history).join(''), input.summary)
  assert.equal(portions(mock.requests[0]).previous, '')
  mock.requests.forEach(r => assertRequest(r))
})

test('exact 48001-character boundary triggers reduction and surrogate-pair chunks stay intact', async () => {
  const mock = mockStream()
  const emojiDelta = '🚀'.repeat(24001) // 48002 UTF-16 units
  const res = await run(mock, { summary: '', delta: emojiDelta })
  assert.ok(mock.requests.length >= 1)
  for (const req of mock.requests) {
    assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(requestText(req)), false)
  }
  assert.ok(res.delta.length <= HANDOFF_DEFAULTS.recentChars)
})

test('lone high surrogate at length=1 chunk fallback still advances without infinite loop', async () => {
  const mock = mockStream()
  await assert.doesNotReject(run(mock, { summary: '\uD800'.repeat(16001), delta: '' }))
})

test('no selected model fails before any stream request', async () => {
  const mock = mockStream()
  await assert.rejects(boundedCheckpoint(mock.ctx, { model: { current: () => undefined } }, new AbortController().signal, large), /No model selected/)
  assert.equal(mock.requests.length, 0)
})

test('full LLM stream vocabulary: interleaved indexes, authoritative block-end, reasoning and usage', async () => {
  const mock = mockStream([
    { type: 'block-start', index: 2, blockType: 'text' },
    { type: 'text-delta', index: 2, text: 'wrong provisional' },
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'private reasoning' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'private final reasoning' } },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: ' A' },
    { type: 'text-delta', index: 1, text: 'B' },
    textEnd('C ', 2),
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 3, reasoningTokens: 4000 } },
    { ...stop, replayState: { response: { opaque: 'private provider state' } } },
  ])
  assert.equal((await run(mock)).summary, 'AB\nC')
})

for (const reason of [
  { kind: 'max-tokens' }, { kind: 'tool-calls' }, { kind: 'future-stop' },
  { kind: 'error', failure: { message: 'provider unreachable', code: 'E_NETWORK' } },
  { kind: 'aborted', failure: { message: 'provider cancelled', code: 'E_ABORTED' } },
  { kind: 'error' },
]) test(`failure ${reason.kind}/${reason.failure?.code ?? 'none'} stops immediately without retry storm`, async () => {
  const mock = mockStream([textEnd('partial summary must not be committed'), { type: 'finish', reason }])
  await assert.rejects(run(mock), error => {
    assert.ok(error.message.includes(reason.failure?.message ?? reason.kind))
    return true
  })
  assert.equal(mock.requests.length, 1)
  assert.equal(mock.closed, 1)
})

test('missing finish rejects partial output without retries', async () => {
  const mock = mockStream([textEnd('apparently complete text')])
  await assert.rejects(run(mock), /missing finish/)
  assert.equal(mock.requests.length, 1)
})

test('thrown stream error is preserved and iterator is closed without retries', async () => {
  const failure = new Error('socket reset mid-stream')
  const mock = mockStream(async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial' }
    throw failure
  })
  await assert.rejects(run(mock), error => error === failure)
  assert.equal(mock.requests.length, 1)
  assert.equal(mock.closed, 1)
})

for (const output of ['', '   \n\t', 'x'.repeat(16001)]) test(`empty/overlong output (${output.length}) fails closed`, async () => {
  const mock = mockStream(resultChunks(output))
  await assert.rejects(run(mock), /safe output budget or was empty/)
  assert.equal(mock.requests.length, 1)
})

test('text deltas after terminal finish and duplicate finish are rejected', async () => {
  for (const chunk of [{ type: 'text-delta', index: 0, text: 'trailing garbage' }, stop]) {
    const mock = mockStream([...resultChunks('checkpoint'), chunk])
    await assert.rejects(run(mock), /after finish/)
    assert.equal(mock.requests.length, 1)
    assert.equal(mock.closed, 1)
  }
})

test('failure after a successful chunk stops at failed chunk, never restarts prior work', async () => {
  const mock = mockStream((_request, number) => number === 2
    ? [{ type: 'finish', reason: { kind: 'error', failure: { message: 'quota exhausted', code: 'E_QUOTA' } } }]
    : resultChunks('first committed in-memory summary'))
  await assert.rejects(run(mock), /quota exhausted/)
  assert.equal(mock.requests.length, 2)
  assert.equal(portions(mock.requests[1]).previous, 'first committed in-memory summary')
})

test('pre-aborted signal stops both lossless and reduction paths', async () => {
  const controller = new AbortController()
  const failure = new Error('cancelled before starting')
  controller.abort(failure)
  const mock = mockStream()
  for (const input of [large, { summary: 'saved', delta: '' }]) {
    await assert.rejects(run(mock, input, controller.signal), error => error === failure)
  }
  assert.equal(mock.requests.length, 0)
})

test('abort during streaming rejects even if provider emits a successful finish', async () => {
  const controller = new AbortController()
  const failure = new Error('user abort mid-stream')
  const mock = mockStream(async function* () {
    yield textEnd('partial summary')
    controller.abort(failure)
    yield stop
  })
  await assert.rejects(run(mock, large, controller.signal), error => error === failure)
  assert.equal(mock.requests.length, 1)
  assert.equal(mock.closed, 1)
})

test('abort after last stream item cannot publish a successful checkpoint', async () => {
  const controller = new AbortController()
  const failure = new Error('user abort on stream completion')
  const mock = mockStream(async function* () {
    yield* resultChunks('checkpoint')
    controller.abort(failure)
  })
  await assert.rejects(run(mock, large, controller.signal), error => error === failure)
  assert.equal(mock.requests.length, 1)
})

function injectedDeadlines() {
  const created = []
  return {
    created,
    deadline(parent, milliseconds) {
      const controller = new AbortController()
      const signal = AbortSignal.any([parent, controller.signal])
      created.push({ parent, milliseconds, controller, signal })
      return signal
    },
  }
}

test('each call has fresh 90s deadline nested under explicit 15-minute operation budget', async () => {
  const deadlines = injectedDeadlines()
  const parent = new AbortController().signal
  const mock = mockStream()
  await run(mock, large, parent, deadlines)
  assert.equal(deadlines.created.length, mock.requests.length + 1)
  const [operation, ...calls] = deadlines.created
  assert.equal(operation.parent, parent)
  assert.equal(operation.milliseconds, 900000)
  assert.equal(new Set(calls.map(call => call.signal)).size, calls.length)
  calls.forEach((call, index) => {
    assert.equal(call.parent, operation.signal)
    assert.equal(call.milliseconds, 90000)
    assert.equal(mock.requests[index].signal, call.signal)
  })
})

for (const expired of ['operation', 'call']) test(`${expired} deadline already exhausted prevents first request`, async () => {
  let count = 0
  const failure = new DOMException(`${expired} timed out`, 'TimeoutError')
  const mock = mockStream()
  await assert.rejects(run(mock, large, new AbortController().signal, {
    deadline(parent) {
      count++
      return count === (expired === 'operation' ? 1 : 2) ? AbortSignal.abort(failure) : parent
    },
  }), error => error === failure)
  assert.equal(mock.requests.length, 0)
})

for (const expired of ['operation', 'call']) test(`${expired} deadline during second chunk rejects without further requests`, async () => {
  const deadlines = injectedDeadlines()
  const failure = new DOMException(`${expired} timed out`, 'TimeoutError')
  const mock = mockStream(async function* (_request, number) {
    yield textEnd('checkpoint')
    if (number === 2) deadlines.created[expired === 'operation' ? 0 : 2].controller.abort(failure)
    yield stop
  })
  await assert.rejects(run(mock, large, new AbortController().signal, deadlines), error => error === failure)
  assert.equal(mock.requests.length, 2)
  assert.equal(mock.closed, 2)
  assert.equal(deadlines.created[0].signal.aborted, expired === 'operation')
})
