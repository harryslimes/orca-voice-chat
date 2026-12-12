import { assert, test } from 'orca/testing'
import { shapeForSpeech, spokenPart } from './speech'
import { classifyTurn, dropLeadingWords, pickAck, transcriptionsUrl, voicesUrl, wav } from './worker'

test('drops code, tables, URLs and long paths; keeps the prose', () => {
  const md = [
    '## Done',
    'I fixed **the bug** in `src/app/main.py` — see [the PR](https://github.com/x/y/pull/1).',
    '```python',
    'print("hi")',
    '```',
    '| a | b |',
    '|---|---|',
    '- Run `pytest` again',
    'Logs are in /home/me/project/logs/run.txt'
  ].join('\n')
  assert.equal(
    shapeForSpeech(md),
    'Done. I fixed the bug in — see the PR. Run pytest again. Logs are in run.txt.'
  )
})

test('keeps short inline code and plain sentences', () => {
  assert.equal(shapeForSpeech('Set `voice` to breeze.'), 'Set voice to breeze.')
})

test('a continued turn sends only the words past what the chat already has', () => {
  // The re-transcription changed a word ("were at" -> "worked at"); counting words still lines up.
  assert.equal(
    dropLeadingWords('Yeah, it was your Samantha. Oh yeah, it worked at that time.', 5),
    'Oh yeah, it worked at that time.'
  )
  assert.equal(dropLeadingWords('Same words again.', 3), '')
})

test('only the part above a --- line is spoken', () => {
  assert.equal(spokenPart('Found three options; details below.\n\n---\n\n1. A\n2. B'), 'Found three options; details below.\n\n')
  assert.equal(spokenPart('No rule here.'), 'No rule here.')
})

test('voices come from the same server as the realtime socket', () => {
  assert.equal(voicesUrl('wss://box.example:8770/v1/realtime?x=1'), 'https://box.example:8770/v1/audio/voices')
})

test('live text uses the same server, as a WAV the endpoint accepts', () => {
  assert.equal(transcriptionsUrl('wss://box.example:8770/v1/realtime'), 'https://box.example:8770/v1/audio/transcriptions')
  const w = wav(Buffer.alloc(4800))
  assert.equal(w.toString('ascii', 0, 4), 'RIFF')
  assert.equal(w.readUInt32LE(24), 24000)
  assert.equal(w.length, 44 + 4800)
})

test('acknowledgements come from the list and never repeat back to back', () => {
  const list = ['On it.', 'One sec.', 'Okay.']
  let prev = ''
  for (let i = 0; i < 20; i++) {
    const a = pickAck(list, () => 0)
    assert.ok(list.includes(a))
    assert.notEqual(a, prev)
    prev = a
  }
  assert.equal(pickAck(['  ', '']), '')
  assert.equal(pickAck(['Only one.']), 'Only one.')
})

test('turns are sorted into questions, requests, closing remarks and the rest', () => {
  const cases: [string, string][] = [
    ['Does this actually put in a question mark if I ask a question?', 'question'],
    ['What features are we missing?', 'question'],
    ['So how much room do we have', 'question'],
    ['Can you check the disk space?', 'request'],
    ['Could you tell the agent to swap in TranscribePsy2?', 'request'],
    ['Delete the tensorfold container, please.', 'request'],
    ['Okay, so make the panel smaller.', 'request'],
    ["Oh yeah, that's fine. Don't worry about that.", 'closing'],
    ['Thanks.', 'closing'],
    ['Yeah, never mind for now.', 'closing'],
    ['Control shift space is better.', 'other'],
    ['I had another idea about the stock responses.', 'other']
  ]
  for (const [text, kind] of cases) assert.equal(classifyTurn(text), kind, text)
})
