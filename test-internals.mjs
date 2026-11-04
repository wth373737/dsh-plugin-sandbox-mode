import assert from 'node:assert/strict'
import { _internals } from './index.js'

const { emptyState, renderDoc, parseDoc, validateAction } = _internals
const meta = { sessionId: 's1', updated: '2026-01-01T00:00:00.000Z' }

const state = {
  brief: 'hello',
  output: 'line1\nline2\n',
  actions: [{ type: 'shell', command: 'echo hi', description: 'say hi' }],
  notes: 'n',
}
assert.deepEqual(parseDoc(renderDoc(state, meta)), state)
assert.deepEqual(parseDoc(renderDoc(emptyState(), meta)), emptyState())

assert.deepEqual(
  validateAction({ type: 'shell', command: 'echo ok', timeoutMs: 1000, continueOnError: true }, 0),
  { type: 'shell', command: 'echo ok', timeoutMs: 1000, continueOnError: true },
)
assert.throws(() => validateAction({ type: 'bash', command: 'x' }, 0))
assert.throws(() => validateAction({ type: 'shell', command: '' }, 0))
assert.throws(() => validateAction({ type: 'shell', command: 'x', extra: 1 }, 0))
assert.throws(() => validateAction({ type: 'shell', command: 'x', timeoutMs: 0 }, 0))

const malformed = renderDoc(state, meta).replace('<!-- sandbox:output:end -->', '')
assert.throws(() => parseDoc(malformed), /missing its "output" section/)

console.log('sandbox-mode internals: ok')
