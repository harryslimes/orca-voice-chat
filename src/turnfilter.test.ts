import { assert, test } from 'orca/testing'
import { judgeTurn, normalise, peakDbfs, phantomReason, SpeechClock, type Segment } from './turnfilter'

const LOUD = -20
const QUIET = -55
const seg = (speechMs: number | null, peak: number | null, playing = false): Segment => ({ speechMs, playing, peakDbfs: peak })

test('normalising ignores case, punctuation and spacing', () => {
  assert.equal(normalise('  Hey, so -- I asked YOU before!  '), 'hey so i asked you before')
  assert.equal(normalise("Don't."), 'dont')
})

test('a short quiet burst heard as a word is dropped', () => {
  for (const word of ['answer.', 'Okay.', 'Good.', 'Boo.']) {
    const v = judgeTurn(word, seg(700, QUIET), null, 0)
    assert.equal(v.keep, false, word)
  }
})

test('a short reply said clearly with nothing playing is kept', () => {
  for (const word of ['Yes.', 'No.', 'Stop.', 'Yes, please.']) {
    const v = judgeTurn(word, seg(450, LOUD), null, 0)
    assert.deepEqual(v, { keep: true, text: word, continues: null }, word)
  }
})

test('while a reply plays, speech under half a second never counts, however loud', () => {
  assert.match(phantomReason('answer.', seg(400, LOUD, true)) ?? '', /short burst while playing/)
  assert.match(phantomReason('answer.', seg(900, QUIET, true)) ?? '', /quiet while playing/)
  assert.equal(phantomReason('Stop.', seg(700, LOUD, true)), null)
})

test('long speech, longer text, push to talk or an unknown duration are never phantoms', () => {
  assert.equal(phantomReason('Okay.', seg(1600, QUIET)), null)
  assert.equal(phantomReason('Last year, um.', seg(800, QUIET)), null)
  assert.equal(phantomReason('Okay.', { ...seg(300, QUIET), deliberate: true }), null)
  assert.equal(phantomReason('Okay.', seg(null, QUIET)), null)
  // No audio to measure: not clear speech, so a short burst still goes.
  assert.notEqual(phantomReason('Okay.', seg(300, null)), null)
})

test('the same transcript again within 30 s is dropped; after that it is a new turn', () => {
  const said = 'Hey, so I asked you before about the Pikopedia session that vanished.'
  const prior = { norm: normalise(said), at: 0, itemId: 'a' }
  const again = judgeTurn('hey so I asked you before about the Pikopedia session that vanished', seg(5000, LOUD), prior, 18_000)
  assert.equal(again.keep, false)
  assert.match(again.keep ? '' : again.reason, /repeat of the turn sent 18\.0 s ago/)
  assert.equal(judgeTurn(said, seg(5000, LOUD), prior, 31_000).keep, true)
})

test('a re-transcribed turn that goes on sends only the new words, as a continuation', () => {
  const first = "Can you fix it? Like, what the hell is going on there?"
  const prior = { norm: normalise(first), at: 0, itemId: 'a' }
  const v = judgeTurn(`${first} Last year, um.`, seg(1800, LOUD), prior, 18_000)
  assert.deepEqual(v, { keep: true, text: 'Last year, um.', continues: 'a' })
  // The new words alone are a phantom: the whole turn goes.
  const w = judgeTurn(`${first} Okay.`, seg(600, QUIET), prior, 18_000)
  assert.equal(w.keep, false)
})

test('peak level is the loudest 100 ms of the audio', () => {
  const rate = 24000
  const pcm = Buffer.alloc(rate * 2) // one second of silence
  for (let i = 0; i < rate / 10; i++) pcm.writeInt16LE(i % 2 ? 16384 : -16384, (rate / 2 + i) * 2) // 100 ms square wave at half scale
  const db = peakDbfs(pcm, rate)!
  assert.ok(db > -7.5 && db < -5.5, String(db))
  assert.equal(peakDbfs(Buffer.alloc(100), rate), null)
  assert.equal(peakDbfs(Buffer.alloc(rate * 2), rate), -120)
})

test('speech time adds each start..stop span, preferring the server audio clock', () => {
  let now = 0
  const c = new SpeechClock(() => now)
  c.started({}, false)
  now = 400
  c.stopped({}, false)
  now = 1000
  c.started({}, true)
  now = 1300
  c.stopped({}, false)
  assert.deepEqual(c.take(), { speechMs: 700, playing: true })
  // Reset after take.
  assert.deepEqual(c.take(), { speechMs: null, playing: false })
  c.started({ audio_start_ms: 5000 }, false)
  now = 9000
  c.stopped({ audio_end_ms: 5600 }, false)
  assert.deepEqual(c.take(), { speechMs: 600, playing: false })
  // A transcript before the stop arrives counts up to now.
  c.started({}, false)
  now = 9800
  assert.deepEqual(c.take(), { speechMs: 800, playing: false })
})
