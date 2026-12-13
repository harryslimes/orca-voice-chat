import { assert, test } from 'orca/testing'
import type { ReadEntry } from './reply'
import { SETTLE_MS, UnpromptedReader, type Speech } from './unprompted'

const user = (text: string): ReadEntry => ({ kind: 'message', role: 'user', text })
const bot = (text: string): ReadEntry => ({ kind: 'message', role: 'assistant', text })
const tool = (name: string): ReadEntry => ({ kind: 'tool', name, state: 'completed' } as ReadEntry)

const spoken = (s: Speech[]): string => s.map((p) => p.text).join(' ').trim()

test('a chat that was already there when listening began is not read', () => {
  const r = new UnpromptedReader()
  const history = [user('hi'), bot('Hello there. How can I help?')]
  r.observe(history, 0)
  assert.deepEqual(r.speak(true, 0), [])
  // Still nothing on the next look, with the same history.
  r.observe(history, 1000)
  assert.deepEqual(r.speak(true, 1000), [])
})

test('a new assistant message that arrives with no voice turn is read, once', () => {
  const r = new UnpromptedReader()
  const history = [user('hi'), bot('Hello.')]
  r.observe(history, 0)
  r.speak(true, 0)
  const grown = [...history, bot('Worker finished: all tests pass.')]
  r.observe(grown, 1000)
  const first = r.speak(true, 1000)
  assert.equal(spoken(first), 'Worker finished: all tests pass.')
  assert.equal(first[first.length - 1].final, true)
  // Looking again changes nothing.
  r.observe(grown, 2000)
  assert.deepEqual(r.speak(true, 2000), [])
})

test('only the part above a --- line is read', () => {
  const r = new UnpromptedReader()
  r.observe([user('go')], 0)
  r.observe([user('go'), bot('Report is ready.\n\n---\n\n- `a.ts`: changed\n')], 100)
  assert.equal(spoken(r.speak(true, 100)), 'Report is ready.')
})

test('a message still being written is read only up to its finished sentences', () => {
  const r = new UnpromptedReader()
  r.observe([user('go')], 0)
  r.observe([user('go'), bot('First sentence is done. The second is still')], 100)
  const early = r.speak(false, 100)
  assert.equal(spoken(early), 'First sentence is done.')
  assert.equal(early.every((p) => !p.final), true)

  // It grows; nothing read so far is repeated, and the end comes when the agent is finished.
  r.observe([user('go'), bot('First sentence is done. The second is still going.')], 200)
  assert.deepEqual(r.speak(false, 200), [])
  r.observe([user('go'), bot('First sentence is done. The second is still going.')], 300)
  const rest = r.speak(true, 300)
  assert.equal(spoken(rest), 'The second is still going.')
  assert.equal(rest[rest.length - 1].final, true)
})

test('the same message keeps one id while it grows', () => {
  const r = new UnpromptedReader()
  r.observe([user('go')], 0)
  r.observe([user('go'), bot('One. Two')], 10)
  const a = r.speak(false, 10)
  r.observe([user('go'), bot('One. Two. Three.')], 20)
  const b = r.speak(true, 20)
  assert.equal(a[0].id, b[0].id)
})

test('a message whose text stops changing counts as finished', () => {
  const r = new UnpromptedReader()
  r.observe([user('go')], 0)
  r.observe([user('go'), bot('Almost done')], 100)
  assert.deepEqual(
    r.speak(false, 100 + SETTLE_MS - 1).map((p) => p.final),
    []
  )
  const settled = r.speak(false, 100 + SETTLE_MS)
  assert.equal(spoken(settled), 'Almost done.')
  assert.equal(settled[0].final, true)
})

test('a window that has slid along is not read as new', () => {
  const r = new UnpromptedReader()
  r.observe([user('a'), bot('Old one.'), user('b'), bot('Middle.')], 0)
  r.speak(true, 0)
  // The oldest entries fall out of the window; the rest is unchanged.
  r.observe([user('b'), bot('Middle.'), user('c'), bot('Newest.')], 1000)
  assert.equal(spoken(r.speak(true, 1000)), 'Newest.')
})

test('a message repeated in the chat is still read as new', () => {
  const r = new UnpromptedReader()
  r.observe([user('a'), bot('Done.')], 0)
  r.speak(true, 0)
  r.observe([user('a'), bot('Done.'), user('b'), bot('Done.')], 1000)
  assert.equal(spoken(r.speak(true, 1000)), 'Done.')
})

test('tool entries are never read, and do not hide a new message', () => {
  const r = new UnpromptedReader()
  r.observe([user('go'), tool('Bash')], 0)
  r.observe([user('go'), tool('Bash'), tool('Bash')], 100)
  assert.deepEqual(r.speak(true, 100), [])
  r.observe([user('go'), tool('Bash'), tool('Bash'), bot('Ran it.')], 200)
  assert.equal(spoken(r.speak(true, 200)), 'Ran it.')
})

test('a window that cannot be placed against the last one reads nothing from it', () => {
  const r = new UnpromptedReader()
  r.observe([user('a'), bot('Before.')], 0)
  r.speak(true, 0)
  // Forty entries came and went between looks: nothing in the new window is known to be new.
  r.observe([user('x'), bot('Lost in between.')], 1000)
  assert.deepEqual(r.speak(true, 1000), [])
})

test('after a voice reply, the messages it read or cut off are closed, and later ones are read', () => {
  const r = new UnpromptedReader()
  r.observe([user('earlier'), bot('Old.')], 0)
  r.speak(true, 0)
  r.observe([user('earlier'), bot('Old.'), user('what changed?')], 400)
  r.observe([user('earlier'), bot('Old.'), user('what changed?'), bot('Here is what changed.')], 500)
  // The voice reply for the turn at index 2 spoke the message after it; closing it leaves nothing.
  r.observe([user('earlier'), bot('Old.'), user('what changed?'), bot('Here is what changed.')], 600, 2)
  assert.deepEqual(r.speak(true, 600), [])
  // A message that arrives after the voice reply is read.
  r.observe([user('earlier'), bot('Old.'), user('what changed?'), bot('Here is what changed.'), bot('Worker is done.')], 1000)
  assert.equal(spoken(r.speak(true, 1000)), 'Worker is done.')
})

test('a message before a voice turn that was still unread is kept for later', () => {
  const r = new UnpromptedReader()
  r.observe([user('a'), bot('Hi.')], 0)
  r.observe([user('a'), bot('Hi.'), bot('Report from the worker.')], 100)
  // A voice turn arrives (its user message is at index 3) and its reply is closed. The report sits
  // before that turn, so the voice reply did not read it.
  r.observe([user('a'), bot('Hi.'), bot('Report from the worker.'), user('b')], 200, 3)
  assert.equal(spoken(r.speak(true, 200)), 'Report from the worker.')
})

test('a closed message is not reopened by later looks', () => {
  const r = new UnpromptedReader()
  r.observe([user('go')], 0)
  r.observe([user('go'), bot('Cut off mid')], 100)
  r.observe([user('go'), bot('Cut off mid')], 200, 0)
  r.observe([user('go'), bot('Cut off mid sentence, more.')], 300)
  assert.deepEqual(r.speak(true, 300), [])
})
