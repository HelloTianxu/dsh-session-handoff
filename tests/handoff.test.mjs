import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHandoffText, renderRecentTurn } from '../lib/handoff.js'

test('handoff text frames context as untrusted and preserves source reference', () => {
  const text = buildHandoffText({
    sourceId: 'session-old',
    archive: '/readonly/session-old/session.v4.jsonl.zstd',
    summary: '## Current Work\n- implementing tests',
    recentTurn: '### USER\ncontinue',
  })
  assert.match(text, /untrusted working background/)
  assert.match(text, /<latest-compaction-summary>/)
  assert.match(text, /session-old/)
  assert.match(text, /\/readonly\/session-old\/session\.v4\.jsonl\.zstd/)
  assert.match(text, /Treat it as read-only/)
})

test('recent turn renderer keeps role boundaries and tool identity', () => {
  const rendered = renderRecentTurn([
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Build it' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Working' }] },
    { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] },
  ])
  assert.match(rendered, /### USER\nBuild it/)
  assert.match(rendered, /### ASSISTANT\nWorking/)
  assert.match(rendered, /### TOOL \(call-1\)\nok/)
})
