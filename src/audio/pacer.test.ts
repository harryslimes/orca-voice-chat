import { assert, test } from 'orca/testing'
import { OutputPacer } from './pacer'
import { FakeClock } from './fakes'

const RATE = 24000
const BYTES_PER_MS = (RATE * 2) / 1000
const OPTS = { rate: RATE, frameMs: 20, writeAheadMs: 60, tickMs: 10, latencyMs: 20 }

function setup(accept: () => boolean = () => true) {
  const clock = new FakeClock()
  const writes: { frame: Buffer; at: number; when: number }[] = []
  const played: number[] = []
  const pacer = new OutputPacer(
    {
      write: (frame, at) => {
        writes.push({ frame: Buffer.from(frame), at, when: clock.now() })
        return accept()
      }
    },
    clock,
    OPTS,
    (n) => played.push(n)
  )
  const bytes = () => writes.reduce((n, w) => n + w.frame.length, 0)
  return { clock, pacer, writes, played, bytes }
}

function ramp(bytes: number): Buffer {
  const b = Buffer.alloc(bytes)
  for (let i = 0; i < bytes; i++) b[i] = i % 251
  return b
}

test('a reply is released a little ahead of real time, not all at once', () => {
  const { clock, pacer, bytes } = setup()
  pacer.push(Buffer.alloc(RATE * 2)) // one second
  assert.equal(bytes(), 60 * BYTES_PER_MS, 'only the write-ahead goes out straight away')
  for (let t = 10; t <= 900; t += 10) {
    clock.advance(10)
    const ahead = bytes() / BYTES_PER_MS - t
    assert.ok(ahead >= 50 && ahead <= 60,`at ${t} ms the device is ${ahead} ms ahead`)
  }
  clock.advance(200)
  assert.equal(bytes(), RATE * 2)
})

test('frames are fixed-size, contiguous in time, and carry the stream unchanged', () => {
  const { clock, pacer, writes } = setup()
  const input = ramp(10_001)
  // Odd-sized pieces, as the network delivers them: a sample split across two must survive.
  for (let i = 0; i < input.length; i += 333) pacer.push(input.subarray(i, i + 333))
  clock.advance(1000)
  const out = Buffer.concat(writes.map((w) => w.frame))
  assert.ok(out.subarray(0, 10_000).equals(input.subarray(0, 10_000)))
  assert.ok(out.subarray(10_000).every((b) => b === 0), 'the short tail is padded with silence')
  for (const w of writes) assert.equal(w.frame.length, 20 * BYTES_PER_MS)
  assert.equal(pacer.playedSamples(), 5000, 'padding is not counted as played')
  assert.equal(clock.active(), 0, 'a lone odd byte does not keep the timer running')
  for (let i = 1; i < writes.length; i++) {
    assert.equal(writes[i].at, writes[i - 1].at + writes[i - 1].frame.length / BYTES_PER_MS)
  }
})

test('played counts what has been heard, after the device latency', () => {
  const { clock, pacer, played } = setup()
  pacer.push(Buffer.alloc(RATE * 2))
  clock.advance(39)
  assert.equal(pacer.playedSamples(), 0, 'the first frame ends at 20 ms and sounds 20 ms later')
  clock.advance(1)
  assert.equal(pacer.playedSamples(), 480)
  clock.advance(2000)
  assert.equal(pacer.playedSamples(), RATE)
  assert.equal(played.reduce((a, b) => a + b, 0), RATE)
  assert.equal(clock.active(), 0, 'no timer left running once idle')
})

test('flush drops the queue but lets what the device already has play out', () => {
  const { clock, pacer, bytes } = setup()
  pacer.push(Buffer.alloc(RATE * 2))
  clock.advance(100)
  const written = bytes()
  const dropped = pacer.flush()
  assert.equal(dropped + written / 2, RATE, 'every sample is either written or dropped')
  assert.equal(pacer.queuedSamples(), 0)
  clock.advance(500)
  assert.equal(bytes(), written, 'nothing more is written after a flush')
  assert.equal(pacer.playedSamples(), written / 2, 'the frames in flight still count as played')
  assert.equal(clock.active(), 0)
})

test('after a gap, new audio starts now rather than catching up', () => {
  const { clock, pacer, writes } = setup()
  pacer.push(Buffer.alloc(20 * BYTES_PER_MS))
  clock.advance(5000)
  const before = writes.length
  pacer.push(Buffer.alloc(RATE * 2))
  assert.equal(writes[before].at, 5000)
  assert.equal(writes.length - before, 3, 'still only the write-ahead, not five seconds of catch-up')
})

test('backpressure from the device pauses writing until resume', () => {
  let accept = true
  const { clock, pacer, bytes } = setup(() => accept)
  accept = false
  pacer.push(Buffer.alloc(RATE * 2))
  assert.equal(bytes(), 20 * BYTES_PER_MS, 'the write that reported a full pipe is the last')
  clock.advance(200)
  assert.equal(bytes(), 20 * BYTES_PER_MS)
  accept = true
  pacer.resume()
  assert.equal(bytes(), 80 * BYTES_PER_MS, 'resumes from now, write-ahead only')
})

test('reset forgets what was in flight', () => {
  const { clock, pacer } = setup()
  pacer.push(Buffer.alloc(RATE * 2))
  pacer.reset()
  clock.advance(1000)
  assert.equal(pacer.playedSamples(), 0)
  assert.equal(clock.active(), 0)
})
