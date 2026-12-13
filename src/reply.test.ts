import { assert, test } from 'orca/testing'
import { findAnchor, newSpeech, OPENING_HOLD_MS, OpeningGate, SpokenLedger, type ReadEntry } from './reply'

const user = (text: string): ReadEntry => ({ kind: 'message', role: 'user', text })
const bot = (text: string): ReadEntry => ({ kind: 'message', role: 'assistant', text })

test('a steer not yet in the chat does not restart the reply it talked over', () => {
  const ledger = new SpokenLedger()
  // Turn 13: its reply is being spoken when the user talks again.
  const t13 = new Set<string>()
  const before = [user('Log into the Mac'), bot("It's alice. I'm in.")]
  assert.deepEqual(newSpeech(before, findAnchor(before, 'Log into the Mac', false), 'c', ledger, t13), ["It's alice. I'm in."])
  ledger.close(t13) // turn 14 stops turn 13's reply

  // Turn 14 was sent with --now but Orca doesn't show it yet: the anchor falls back to turn 13.
  const later = [user('Log into the Mac'), bot("It's alice. I'm in. It's an M2 Max.")]
  const at = findAnchor(later, 'OmniVoice on the Mac would be cool', true)
  assert.equal(at, 0)
  assert.deepEqual(newSpeech(later, at, 'c', ledger, new Set()), [], 'nothing of the old reply is said again')
})

test('the answer to the steer is still spoken once it follows the old reply', () => {
  const ledger = new SpokenLedger()
  const t13 = new Set<string>()
  newSpeech([user('a'), bot('Old reply.')], 0, 'c', ledger, t13)
  ledger.close(t13)
  const entries = [user('a'), bot('Old reply, finished.'), bot('Yes, OmniVoice runs there.')]
  assert.deepEqual(newSpeech(entries, findAnchor(entries, 'not shown yet', true), 'c', ledger, new Set()), ['Yes, OmniVoice runs there.'])
})

test('a reply that is not interrupted continues where it left off', () => {
  const ledger = new SpokenLedger()
  const t = new Set<string>()
  assert.deepEqual(newSpeech([user('q'), bot('One.')], 0, 'c', ledger, t), ['One.'])
  assert.deepEqual(newSpeech([user('q'), bot('One. Two.')], 0, 'c', ledger, t), ['Two.'])
})

test('the same question in another chat is a different message', () => {
  const ledger = new SpokenLedger()
  const t = new Set<string>()
  newSpeech([user('q'), bot('Here.')], 0, 'a', ledger, t)
  ledger.close(t)
  assert.deepEqual(newSpeech([user('q'), bot('There.')], 0, 'b', ledger, new Set()), ['There.'])
})

test('a message still being written is spoken a finished sentence at a time, never with a stray full stop', () => {
  const ledger = new SpokenLedger()
  const t = new Set<string>()
  assert.deepEqual(newSpeech([user('q'), bot('Great')], 0, 'c', ledger, t, false), [], 'an unfinished sentence waits')
  assert.deepEqual(newSpeech([user('q'), bot('Great. Enjoy test')], 0, 'c', ledger, t, false), ['Great.'])
  assert.deepEqual(newSpeech([user('q'), bot('Great. Enjoy testing it.')], 0, 'c', ledger, t, true), ['Enjoy testing it.'])
})

test('an earlier message is whole even while the agent is still working', () => {
  const ledger = new SpokenLedger()
  assert.deepEqual(newSpeech([user('q'), bot('On it'), bot('Look')], 0, 'c', ledger, new Set(), false), ['On it.'])
})

test('a short opening sentence waits to be said with the next one', () => {
  const g = new OpeningGate()
  assert.deepEqual(g.add(['Okay.'], 0, false), [], 'held: too short to go alone')
  assert.deepEqual(g.add(['The Mac benchmarks are in, and they look good.'], 700, false), ['Okay. The Mac benchmarks are in, and they look good.'])
  assert.deepEqual(g.add(['Next.'], 1400, false), ['Next.'], 'only the opening is held')
})

test('a held opening goes after the hold time, or when the reply is complete', () => {
  const late = new OpeningGate()
  assert.deepEqual(late.add(['On it.'], 0, false), [])
  assert.deepEqual(late.add([], OPENING_HOLD_MS, false), ['On it.'])
  const done = new OpeningGate()
  assert.deepEqual(done.add(['Done.'], 0, true), ['Done.'])
})
