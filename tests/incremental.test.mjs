import test from 'node:test'
import assert from 'node:assert/strict'
import { checkpointAndDelta, boundedCheckpoint } from '../lib/incremental.js'

const msg = (text, kind = 'user', role = 'user') => ({ role, source: { kind }, content: [{ type: 'text', text }] })
const capture = messages => checkpointAndDelta({
  deriveMessages: () => messages,
  snapshotEvents() { assert.fail('replaced event-log history must never be read') },
  deriveEventMessage() { assert.fail('event-log messages must never be replayed') },
})
const source = { id: 'source', model: { current: () => ({ provider: 'test-provider', model: 'test-model' }) } }
const large = { summary: '', delta: 'x'.repeat(100001) }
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
function assertRequest(request) {
  assert.equal(request.provider, source.model.current().provider)
  assert.equal(request.model, source.model.current().model)
  assert.equal(request.sessionId, source.id)
  assert.equal(request.maxTokens, 4096)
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

test('only latest checkpoint and surviving surface tail, never replaced log history', () => {
  const captured = capture([
    msg('replaced old'), msg('stale summary', 'compact-checkpoint'), msg('already covered'),
    msg('new summary', 'compact-checkpoint'), msg('retained tail before compaction event'), msg('new work'),
  ])
  assert.equal(captured.summary, 'new summary')
  assert.doesNotMatch(captured.delta, /replaced|stale|already covered|new summary/)
  assert.match(captured.delta, /retained tail before compaction event/)
  assert.match(captured.delta, /new work/)
})

test('zero history, absent checkpoint and absent source remain valid', () => {
  assert.deepEqual(capture([]), { summary: '', delta: '' })
  assert.deepEqual(capture([{ role: 'user', content: [{ type: 'text', text: 'new task' }] }]), {
    summary: '', delta: '### user\n[{"type":"text","text":"new task"}]',
  })
  assert.deepEqual(capture([{ role: 'user' }]), { summary: '', delta: '' })
})

test('checkpoint text excludes reasoning and empty/missing content is safe', () => {
  const checkpoint = msg('goal', 'compact-checkpoint')
  checkpoint.content.push({ type: 'reasoning', text: 'private thought' }, { type: 'text', text: 'next step' })
  assert.deepEqual(capture([checkpoint]), { summary: 'goal\nnext step', delta: '' })
  assert.deepEqual(capture([{ role: 'user', source: { kind: 'compact-checkpoint' } }]), { summary: '', delta: '' })
})

test('runtime roles and private reasoning filtered without dropping necessary producer context', () => {
  const messages = [
    msg('system rules', 'system-prompt', 'system'), msg('developer rules', 'tool-updates', 'developer'),
    msg('mis-rol ed system rules', 'system-prompt'),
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

test('nested handoff summary is retained without parsing delimiters or losing previous tails', async () => {
  const nested = '# Previous Session Handoff\n<latest-compaction-summary>\nold goal\n</latest-compaction-summary>\n<recent-working-context>\nunfinished /src/a.js\n</recent-working-context>'
  const wrapper = `# Previous Session Handoff\n<latest-compaction-summary>\n${nested}\n</latest-compaction-summary>\n<recent-working-context>\nnewer tool error\n</recent-working-context>`
  const captured = capture([msg('covered raw history'), msg(wrapper, 'session-handoff'), msg('latest user request')])
  assert.equal(captured.summary, wrapper)
  assert.doesNotMatch(captured.delta, /covered raw history|old goal|newer tool error/)
  const mock = mockStream()
  assert.deepEqual(await run(mock, captured), captured)
  assert.equal(mock.requests.length, 0)
  assert.equal(capture([msg(wrapper, 'session-handoff'), msg('fresh compact', 'compact-checkpoint')]).summary, 'fresh compact')
})

for (const input of [
  { summary: '', delta: '' }, { summary: 'saved', delta: '' }, { summary: '', delta: 'new' },
  { summary: 'saved', delta: 'recent' }, { summary: 's'.repeat(16000), delta: 'd'.repeat(84000) },
]) test(`lossless fast path makes zero calls (summary ${input.summary.length}, delta ${input.delta.length})`, async () => {
  const result = await boundedCheckpoint({}, {}, new AbortController().signal, input)
  assert.deepEqual(result, input)
})

test('valid checkpoint is reused, new summaries replace it and incremental chunks are consumed exactly once', async () => {
  const input = { summary: 'previous exact checkpoint', delta: '0123456789'.repeat(11000) }
  const mock = mockStream((_request, number) => resultChunks(`new checkpoint ${number}`))
  const result = await run(mock, input)
  assert.equal(mock.requests.length, 5)
  assert.equal(result.summary, 'new checkpoint 5')
  assert.equal(result.delta, '(incremental content merged into the checkpoint above)')
  assert.equal(portions(mock.requests[0]).previous, input.summary)
  assert.equal(mock.requests.map(request => portions(request).history).join(''), input.delta)
  for (const [index, request] of mock.requests.entries()) {
    assertRequest(request)
    if (index > 0) {
      assert.equal(portions(request).previous, `new checkpoint ${index}`)
      assert.ok(!requestText(request).includes(input.summary))
    }
  }
  assert.equal(mock.closed, 5)
  const again = mockStream()
  assert.deepEqual(await run(again, result), result)
  assert.equal(again.requests.length, 0, 'fresh checkpoint must not be recomputed')
})

test('900k increment uses bounded requests even at maximum accepted checkpoint size', async () => {
  const input = { summary: 'S'.repeat(16000), delta: '0123456789'.repeat(90000) }
  const mock = mockStream(resultChunks('M'.repeat(16000)))
  const result = await run(mock, input)
  assert.equal(result.summary.length, 16000)
  assert.ok(mock.requests.length >= 38)
  assert.ok(mock.requests.length <= 40, 'no hidden retries or reprocessing')
  assert.equal(mock.requests.map(request => portions(request).history).join(''), input.delta)
  for (const request of mock.requests) assertRequest(request)
  assert.equal(requestText(mock.requests[0]).length, 40000)
})

for (const input of [
  { summary: 's'.repeat(16001), delta: '' },
  { summary: 's'.repeat(110000), delta: '' },
  { summary: 's'.repeat(110000), delta: 'new important task' },
]) test(`oversized checkpoint is itself reduced losslessly as input (${input.summary.length}/${input.delta.length})`, async () => {
  const mock = mockStream()
  const result = await run(mock, input)
  assert.equal(result.summary, 'updated checkpoint')
  assert.equal(mock.requests.map(request => portions(request).history).join(''), `${input.summary}\n\n${input.delta}`)
  assert.equal(portions(mock.requests[0]).previous, '')
  mock.requests.forEach(assertRequest)
})

test('no checkpoint and exact 100001-character boundary triggers reduction', async () => {
  const mock = mockStream()
  await run(mock)
  assert.equal(mock.requests.length, 5)
  assert.equal(portions(mock.requests[0]).previous, '')
  assert.equal(mock.requests.map(request => portions(request).history).join(''), large.delta)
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
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 3, reasoningTokens: 4 } },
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

test('each call has fresh 55s deadline nested under explicit 15-minute operation budget', async () => {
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
    assert.equal(call.milliseconds, 55000)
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
