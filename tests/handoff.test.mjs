import test from 'node:test'
import assert from 'node:assert/strict'
import { buildHandoffText, textOfBlocks } from '../lib/handoff.js'

test('handoff preserves checkpoint and delta as untrusted nonexecuting background', () => {
  const text = buildHandoffText({ sourceId: 'old-session', summary: 'summary-marker', recentTurn: 'delta-marker', sessionsRoot: '/readonly/sessions' })
  for (const marker of ['summary-marker', 'delta-marker', '/readonly/sessions', 'old-session', 'untrusted working background', 'Treat it as read-only', 'Wait for the current user']) assert.ok(text.includes(marker))
})
test('handoff explicitly represents missing summary, delta and root', () => {
  const text = buildHandoffText({ sourceId: 's', summary: '', recentTurn: '' })
  for (const marker of ['(no prior summary)', '(no uncovered messages)', '(unavailable)']) assert.ok(text.includes(marker))
})
test('history verification uses text blocks only', () => {
  assert.equal(textOfBlocks([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'private' }, { type: 'text', text: 'b' }]), 'a\nb')
  assert.equal(textOfBlocks([]), '')
})
