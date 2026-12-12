import { assert, test } from 'orca/testing'
import { PLAYING_WINDOW_MS, TurnDiagnostics } from './diagnostics'

test('turn events are counted, and split by whether playback was going', () => {
  let t = 0
  const d = new TurnDiagnostics(() => t)
  d.event({ type: 'input_audio_buffer.speech_started' })
  d.event({ type: 'input_audio_buffer.committed' })
  d.played()
  t += PLAYING_WINDOW_MS // the reply's last sample just went out: an echo reported now still counts
  d.event({ type: 'input_audio_buffer.speech_started' })
  d.event({ type: 'conversation.item.input_audio_transcription.failed', error: { code: 'no_speech' } })
  t += 1
  d.event({ type: 'conversation.item.input_audio_transcription.failed', error: { code: 'no_speech' } })
  d.event({ type: 'conversation.item.input_audio_transcription.failed' })
  assert.deepEqual(d.speechStarted, { all: 2, playing: 1 })
  assert.deepEqual(d.committed, { all: 1, playing: 0 })
  assert.deepEqual(d.failed.get('no_speech'), { all: 2, playing: 1 })
  assert.deepEqual(d.failed.get('unknown'), { all: 1, playing: 0 })
  const line = d.line({
    delayMs: 132,
    erleDb: 18.25,
    frames: 1500,
    referenceShort: 0,
    errors: 0,
    gapSamples: 0,
    trimmedSamples: 0,
    overflowSamples: 0,
    reanchors: 0
  })
  assert.equal(
    line,
    'diag: aec delay=132ms erle=18.3dB frames=1500 | speech_started=2 (1 playing) committed=1 (0 playing) failed: no_speech=2 (1 playing) unknown=1 (0 playing)'
  )
  assert.ok(d.line(null).startsWith('diag: aec off |'))
})
