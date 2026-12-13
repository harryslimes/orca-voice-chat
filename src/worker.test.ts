import { assert, test } from 'orca/testing'
import { shapeForSpeech, spokenPart } from './speech'
import { classifyTurn, dropLeadingWords, navReplyFrom, pickAck, sttModelsUrl, transcriptionsUrl, voicesUrl, wav } from './worker'
import { SETUP_MESSAGE, formatServerTest, formatServerTestError, parseServerUrl, serverSetupError } from './server'
import { NO_STT_CHOICE, parseSttModels, sttErrorNotice, sttModelInUse } from './stt'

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
    dropLeadingWords('Yeah, it was your Maria. Oh yeah, it worked at that time.', 5),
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

test('transcription models come from the same server as the realtime socket', () => {
  assert.equal(
    sttModelsUrl('ws://box.example:8770/v1/realtime?x=1'),
    'http://box.example:8770/v1/audio/transcription-models'
  )
})

test('the models response is parsed; availability and the default survive', () => {
  const r = parseSttModels(200, {
    object: 'list',
    default: 'cohere-2',
    data: [
      { id: 'cohere-2', description: 'Cohere Transcribe 2 (2B)', default: true, available: true },
      { id: 'other', description: 'Other', available: false },
      { id: 'bare' },
      { description: 'no id' }
    ]
  })
  assert.equal(r.default, 'cohere-2')
  assert.equal(r.error, undefined)
  assert.deepEqual(r.models.map((m) => [m.id, m.available]), [['cohere-2', true], ['other', false], ['bare', true]])
  // No top-level default: the flagged entry is it.
  assert.equal(parseSttModels(200, { data: [{ id: 'a' }, { id: 'b', default: true }] }).default, 'b')
})

test('an older server without the endpoint gives an empty list and a friendly error, not a throw', () => {
  for (const status of [404, 405]) {
    const r = parseSttModels(status, null)
    assert.deepEqual(r.models, [])
    assert.equal(r.error, NO_STT_CHOICE)
  }
  assert.ok(parseSttModels(500, null).error?.includes('500'))
  // A 200 that is not the list (a proxy's page, an empty list) is also just "nothing to offer".
  assert.deepEqual(parseSttModels(200, null).models, [])
  assert.ok(parseSttModels(200, { data: 'nope' }).error)
  assert.equal(parseSttModels(200, { data: [] }).error, NO_STT_CHOICE)
})

test('model errors are worded for the panel; other errors are not model errors', () => {
  assert.ok(sttErrorNotice({ code: 'transcription_model_failed', param: 'x', message: 'boom' }, 'y')?.includes('"x"'))
  // Unknown-model errors may not name the id: fall back to what we asked for.
  assert.ok(sttErrorNotice({ code: 'unknown_transcription_model' }, 'asked')?.includes('"asked"'))
  assert.equal(sttErrorNotice({ code: 'turn_not_waiting' }, ''), null)
  assert.equal(sttErrorNotice(undefined, ''), null)
})

test('the model in use is read from session events', () => {
  assert.equal(sttModelInUse({ session: { audio: { input: { transcription: { model: 'cohere-2' } } } } }), 'cohere-2')
  assert.equal(sttModelInUse({ session: {} }), '')
})

test('an empty or blank server URL fails fast with the setup message', () => {
  assert.equal(serverSetupError(''), SETUP_MESSAGE)
  assert.equal(serverSetupError('   '), SETUP_MESSAGE)
  assert.equal(serverSetupError('wss://voice.example:8770/v1/realtime'), null)
  assert.ok(SETUP_MESSAGE.includes('Voice server'))
})

test('a typed server URL must be ws or wss', () => {
  assert.deepEqual(parseServerUrl(' wss://voice.example:8770/v1/realtime '), { url: 'wss://voice.example:8770/v1/realtime' })
  assert.ok('error' in parseServerUrl(''))
  assert.ok('error' in parseServerUrl('voice.example'))
  assert.ok('error' in parseServerUrl('https://voice.example/'))
})

test('the connection test asks the voices endpoint and words the outcome', () => {
  assert.equal(voicesUrl('wss://voice.example:8770/v1/realtime?agent=external'), 'https://voice.example:8770/v1/audio/voices')
  assert.equal(voicesUrl('ws://voice.example:8770/v1/realtime'), 'http://voice.example:8770/v1/audio/voices')
  assert.deepEqual(formatServerTest(200, { voices: [{}, {}, {}] }), { ok: true, message: 'Connected, 3 voices' })
  assert.deepEqual(formatServerTest(200, { voices: [{}] }), { ok: true, message: 'Connected, 1 voice' })
  assert.equal(formatServerTest(404, null).ok, false)
  assert.ok(formatServerTest(404, null).message.includes('404'))
  assert.equal(formatServerTest(200, { nope: 1 }).ok, false)
  assert.ok(formatServerTestError(new Error('ECONNREFUSED')).message.includes('ECONNREFUSED'))
})

test('the voice-nav reply is read from the host wrapper .result', () => {
  const wrapped = { result: { outcome: 'went', said: 'Now in snowstorm lite' } }
  assert.deepEqual(navReplyFrom(wrapped), { outcome: 'went', said: 'Now in snowstorm lite' })
  // A bare reply, not wrapped, is not read: only .result counts.
  assert.equal(navReplyFrom({ outcome: 'went', said: 'Now in snowstorm lite' }), null)
  assert.equal(navReplyFrom({ result: { outcome: 'maybe', said: 'x' } }), null)
  assert.equal(navReplyFrom(null), null)
})

test('the voice-nav confirm and cancelled replies are read from .result', () => {
  const pending = { id: 'p1', question: 'Run Rename tab?', expiresInMs: 8000 }
  assert.deepEqual(navReplyFrom({ result: { outcome: 'confirm', said: 'Run Rename tab?', pending } }), {
    outcome: 'confirm',
    said: 'Run Rename tab?',
    pending
  })
  assert.deepEqual(navReplyFrom({ result: { outcome: 'cancelled', said: 'Cancelled' } }), { outcome: 'cancelled', said: 'Cancelled' })
})
