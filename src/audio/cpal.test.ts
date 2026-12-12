import { assert, test } from 'orca/testing'
import { CpalBackend } from './cpal'
import { chooseBackend } from './index'
import type { EchoCanceller } from './backend'
import { FakeClock, fakeSidecarSpawn, type FakeSidecar } from './fakes'

const RATE = 24000
const FRAME = 960 // 20 ms of PCM16 mono at 24 kHz, in bytes
const AHEAD = 2400 // the default 100 ms write-ahead, in samples

async function setup(opts: { aec?: EchoCanceller; device?: string; outputDevice?: string; hello?: Parameters<FakeSidecar['hello']>[0] } = {}) {
  const clock = new FakeClock()
  const { spawn, procs } = fakeSidecarSpawn()
  const logs: string[] = []
  const backend = new CpalBackend({ clock, spawn, locate: async () => '/plugin/bin/linux-x64/orca-voice-audio', log: (l) => logs.push(l) })
  const mic: Buffer[] = []
  const ended: string[] = []
  const played: number[] = []
  backend.on('mic', (f) => mic.push(f))
  backend.on('ended', (r) => ended.push(r))
  backend.on('played', (_n, total) => played.push(total))
  const starting = backend.start({ rate: RATE, device: opts.device ?? 'Arctis', outputDevice: opts.outputDevice, aec: opts.aec })
  await Promise.resolve()
  const side = procs[0]
  side.hello(opts.hello)
  const devices = await starting
  return { clock, backend, side, procs, mic, ended, played, logs, devices }
}

// Plays the part of a device pulling `samples` every `ms`: reports what it took, due `latencyUs`
// later on the sidecar clock (which here runs 1 s ahead of the backend's).
function device(side: FakeSidecar, clock: FakeClock, ms = 10, latencyUs = 30_000) {
  let index = 0
  const per = (RATE * ms) / 1000
  return () => {
    const n = Math.min(per, side.playedSamples() - index)
    const nowUs = (clock.now() + 1000) * 1000
    if (n > 0) side.consumed(nowUs, nowUs + latencyUs, index, n)
    index += n
  }
}

test('start: runs the helper with the session format and both matches; names come from its hello', async () => {
  const { side, devices } = await setup({ device: 'Arctis', outputDevice: 'hdmi', hello: { output: { name: 'HDMI 2' } } })
  assert.equal(side.file, '/plugin/bin/linux-x64/orca-voice-audio')
  assert.deepEqual(side.args, ['run', '--rate', '24000', '--frame-ms', '20', '--input', 'Arctis', '--output', 'hdmi'])
  assert.deepEqual(devices, { input: 'Fake Mic', output: 'HDMI 2' })
})

test('start: a match that missed is logged with the default used instead', async () => {
  const { logs } = await setup({ device: 'Arctis', hello: { input: { matched: false, name: 'Built-in Microphone' } } })
  assert.ok(logs.some((l) => l.includes('no mic matching "Arctis"; using the default, Built-in Microphone')), logs.join('\n'))
})

test('start: fails with the helper\'s own reason when it can\'t open the mic, or dies first', async () => {
  for (const kill of [
    (s: FakeSidecar) => s.error('fatal', "can't open the microphone: permission denied", true),
    (s: FakeSidecar) => s.exit(1)
  ]) {
    const { spawn, procs } = fakeSidecarSpawn()
    const clock = new FakeClock()
    const backend = new CpalBackend({ clock, spawn, locate: async () => '/x' })
    const ended: string[] = []
    backend.on('ended', (r) => ended.push(r))
    const starting = backend.start({ rate: RATE, device: '' })
    await Promise.resolve()
    kill(procs[0])
    await assert.rejects(starting, /permission denied|exit 1/)
    assert.deepEqual(ended, [], 'a start that failed is not also an ended session')
    assert.ok(procs[0].killed.length > 0)
    assert.equal(clock.active(), 0)
  }
  const backend = new CpalBackend({ locate: async () => Promise.reject(new Error('no audio helper for this system')) })
  await assert.rejects(backend.start({ rate: RATE, device: '' }), /no audio helper/)
})

test('start: a helper that never answers times out', async () => {
  const { spawn, procs } = fakeSidecarSpawn()
  const clock = new FakeClock()
  const backend = new CpalBackend({ clock, spawn, locate: async () => '/x', startTimeoutMs: 3000 })
  const starting = backend.start({ rate: RATE, device: '' })
  await Promise.resolve()
  clock.advance(3000)
  await assert.rejects(starting, /did not open the devices in time/)
  assert.ok(procs[0].killed.length > 0)
})

test('playback: kept only the write-ahead ahead of the device; the AEC gets exactly what the device took, when it will be heard', async () => {
  const rendered: { pcm: Buffer; at: number }[] = []
  const aec: EchoCanceller = { render: (f, at) => rendered.push({ pcm: Buffer.from(f), at }), capture: (f) => f }
  const { clock, backend, side, played } = await setup({ aec })
  const reply = Buffer.alloc(RATE * 2) // one second
  for (let i = 0; i < reply.length; i += 2) reply.writeInt16LE((i * 7) % 30000, i)
  backend.play(reply)
  assert.equal(side.playedSamples(), AHEAD, 'only the write-ahead goes at once')
  assert.equal(backend.queuedSamples(), RATE)
  const pull = device(side, clock)
  clock.every(10, pull)
  clock.advance(100)
  assert.ok(side.playedSamples() <= 10 * 240 + AHEAD, 'never more than the write-ahead past what was taken')
  clock.advance(1000)
  assert.equal(side.playedSamples(), RATE)
  assert.ok(Buffer.concat(rendered.map((r) => r.pcm)).equals(reply), 'render saw every sample, in order, once')
  // Due times map from the sidecar clock (1 s ahead) to ours, plus the 30 ms device latency.
  assert.equal(rendered[0].at, 10 + 30)
  assert.equal(rendered[1].at - rendered[0].at, 10)
  clock.advance(100)
  assert.equal(backend.playedSamples(), RATE, 'all played once heard')
  assert.equal(played.at(-1), RATE)
  assert.equal(backend.queuedSamples(), 0)
})

test('played counts samples only once their due time has passed', async () => {
  const { clock, backend, side } = await setup()
  backend.play(Buffer.alloc(FRAME))
  side.consumed(1_000_000, 1_050_000, 0, 480) // heard 50 ms from now
  clock.advance(60)
  assert.equal(backend.playedSamples(), 0, 'due at 50 ms, lasting 20 ms')
  clock.advance(15)
  assert.equal(backend.playedSamples(), 480)
})

test('flush: drops the queue here and in the helper; new audio waits for the helper to confirm', async () => {
  const { clock, backend, side } = await setup()
  backend.play(Buffer.alloc(RATE * 2))
  side.consumed(1000, 1000, 0, 480)
  const dropped = backend.flush()
  assert.equal(dropped, RATE - 480, 'everything not yet handed to the device')
  assert.equal(side.sent.at(-1)?.type, 'F')
  clock.advance(500)
  const before = side.playedSamples()
  backend.play(Buffer.alloc(FRAME * 4))
  assert.equal(side.playedSamples(), before, 'the helper still holds the flushed write-ahead')
  side.dropped(2000, AHEAD)
  assert.equal(side.playedSamples(), before + 4 * 480, 'confirmed: the next reply goes straight out')
  assert.equal(backend.queuedSamples(), 4 * 480)
  assert.deepEqual(side.killed, [], 'barge-in never restarts the helper')
})

test('a short tail waits a tick for more audio while the helper is busy, and goes at once when it is idle', async () => {
  const { clock, backend, side } = await setup()
  backend.play(Buffer.alloc(FRAME + 100))
  assert.equal(side.playedSamples(), 480, 'the whole frame goes, the 50-sample tail waits')
  backend.play(Buffer.alloc(FRAME - 100))
  assert.equal(side.playedSamples(), 960, 'the rest came: a whole frame again')
  backend.play(Buffer.alloc(100))
  assert.equal(side.playedSamples(), 960)
  clock.advance(10)
  assert.equal(side.playedSamples(), 1010, 'nothing more came within a tick')

  const idle = await setup()
  idle.backend.play(Buffer.alloc(100))
  assert.equal(idle.side.playedSamples(), 50, 'helper idle: no reason to hold it')
})

test('a full pipe pauses output until it drains', async () => {
  const { clock, backend, side } = await setup()
  side.full = true
  backend.play(Buffer.alloc(RATE * 2))
  assert.equal(side.playedSamples(), 480)
  side.consumed(1000, 1000, 0, 480)
  clock.advance(100)
  assert.equal(side.playedSamples(), 480)
  side.drain()
  assert.ok(side.playedSamples() > 480)
})

test('no speaker: what the helper drops is written off, so the reply drains instead of stalling', async () => {
  const { clock, backend, side } = await setup()
  backend.play(Buffer.alloc(RATE)) // half a second
  side.error('output', 'no such device', false)
  // The helper answers every 'P' it can't play with a 'D' for it.
  let written = 0
  for (let i = 0; i < 20 && backend.queuedSamples() > 0; i++) {
    const n = side.playedSamples() - written
    written += n
    side.dropped(1000, n)
  }
  assert.equal(backend.queuedSamples(), 0)
  assert.equal(side.playedSamples(), RATE / 2)
  clock.advance(100)
  assert.equal(backend.playedSamples(), 0, 'nothing was heard')
})

test('mic: whole frames through the AEC at their capture end, mapped onto the backend clock', async () => {
  const captured: number[] = []
  const aec: EchoCanceller = {
    render: () => undefined,
    capture: (f, at) => {
      captured.push(at)
      return Buffer.from(f.map((b) => b ^ 0xff))
    },
    close: () => captured.push(-1)
  }
  const { clock, backend, side, mic } = await setup({ aec })
  clock.advance(500)
  // Sent as the frame ended, arriving at once: sidecar 1_020_000 us is 500 ms here.
  side.mic(1_000_000, 1_020_000, Buffer.alloc(FRAME))
  clock.advance(20)
  side.mic(1_020_000, 1_040_000, Buffer.alloc(FRAME))
  clock.advance(20)
  side.mic(1_040_000, 1_060_000, Buffer.alloc(FRAME - 2)) // malformed: dropped
  assert.equal(mic.length, 2)
  assert.ok(mic.every((f) => f.length === FRAME && f.every((b) => b === 0xff)), 'went through capture()')
  assert.deepEqual(captured, [500, 520], 'capture time + 20 ms, i.e. the frame end')
  backend.stop()
  assert.equal(captured.at(-1), -1, 'stop closes the AEC')
})

test('the helper dying ends the session once; a fatal device error does too; stop() is quiet', async () => {
  const a = await setup()
  a.side.exit(3)
  a.side.exit(3)
  assert.deepEqual(a.ended, ['Audio helper stopped (exit 3)'])

  const b = await setup()
  b.side.error('input', 'The requested device is no longer available', true)
  assert.deepEqual(b.ended, ['The requested device is no longer available'])
  b.side.error('output', 'underrun', false)
  assert.ok(b.logs.includes('audio output: underrun'))

  const c = await setup()
  c.backend.play(Buffer.alloc(RATE * 2))
  c.backend.stop()
  c.side.exit(null)
  assert.deepEqual(c.ended, [])
  assert.equal(c.side.sent.at(-1)?.type, 'Q')
  assert.ok(c.side.ended && c.side.killed.length === 1)
  const sent = c.side.playedSamples()
  c.backend.play(Buffer.alloc(FRAME))
  assert.equal(c.side.playedSamples(), sent, 'nothing is sent after stop')
  assert.equal(c.clock.active(), 0)
})

test('backend choice: pw-cat on Linux, the sidecar elsewhere, the environment overrides', () => {
  assert.equal(chooseBackend('linux', {}), 'pwcat')
  assert.equal(chooseBackend('darwin', {}), 'cpal')
  assert.equal(chooseBackend('win32', {}), 'cpal')
  assert.equal(chooseBackend('linux', { ORCA_VOICE_AUDIO_BACKEND: 'cpal' }), 'cpal')
  assert.equal(chooseBackend('linux', { ORCA_VOICE_AUDIO_BACKEND: ' Native ' }), 'cpal')
  assert.equal(chooseBackend('darwin', { ORCA_VOICE_AUDIO_BACKEND: 'pipewire' }), 'pwcat')
  assert.equal(chooseBackend('linux', { ORCA_VOICE_AUDIO_BACKEND: 'something-else' }), 'pwcat')
})
