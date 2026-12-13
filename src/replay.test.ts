import { assert, test } from 'orca/testing'
import { lastReplySpeech, speechPieces } from './replay'

test('replay says the spoken part of the newest assistant message, even one never spoken', () => {
  const entries = [
    { kind: 'message', role: 'user', text: 'hi' },
    { kind: 'message', role: 'assistant', text: 'An older reply.' },
    { kind: 'message', role: 'user', text: 'and then?' },
    { kind: 'tool', role: null, text: 'ran tests' },
    { kind: 'message', role: 'assistant', text: 'All **done**, the tests pass.\n\n---\n\n- `src/a.ts`: changed\n' },
    { kind: 'tool', role: null, text: 'more' }
  ]
  assert.equal(lastReplySpeech(entries), 'All done, the tests pass.')
  assert.equal(lastReplySpeech([{ kind: 'message', role: 'user', text: 'hi' }]), '')
})

test('long speech is cut at sentence ends into pieces to synthesise in turn', () => {
  const text = 'One two three. Four five six! Seven eight nine? Ten'
  assert.deepEqual(speechPieces(text, 20), ['One two three.', 'Four five six!', 'Seven eight nine?', 'Ten'])
  assert.deepEqual(speechPieces(text, 1000), [text])
  assert.deepEqual(speechPieces(''), [])
})

test('an ellipsis is not read as a long pause', async () => {
  const { shapeForSpeech } = await import('./speech')
  assert.equal(shapeForSpeech('I can add a small "Sent to …" line under it.'), 'I can add a small "Sent to " line under it.')
  assert.equal(shapeForSpeech('Let me think... right, done.'), 'Let me think right, done.')
})
