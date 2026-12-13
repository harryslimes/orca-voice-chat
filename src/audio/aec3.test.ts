import { assert, test } from 'orca/testing'
import { AEC_RATE, Aec3Canceller, ReductionMeter, ReferenceFeeder, StreamResampler, createAec3, type Aec3Engine } from './aec3'
import { OutputPacer } from './pacer'
import { FakeClock } from './fakes'

const BLOCK = 320 // 20 ms at 16 kHz

const filled = (n: number, v: number) => new Float32Array(n).fill(v)

test('feeder: each render frame lands at the mic index its `at` maps to, zeros in the gaps', () => {
  const f = new ReferenceFeeder()
  const ref: number[] = []
  // First mic block arrives at 20 ms: mic sample 0 was captured at t=0.
  ref.push(...f.mic(BLOCK, 20))
  assert.equal(f.anchor(), 0)
  f.render(filled(BLOCK, 1), 40) // index 640
  f.render(filled(BLOCK, 2), 100) // index 1600, after a 40 ms gap
  for (let t = 40; t <= 140; t += 20) ref.push(...f.mic(BLOCK, t))
  assert.equal(ref.length, 7 * BLOCK)
  const at = (v: number) => ref.indexOf(v)
  assert.equal(at(1), 640)
  assert.equal(at(2), 1600)
  assert.equal(ref.filter((v) => v === 1).length, BLOCK)
  assert.equal(ref.filter((v) => v === 2).length, BLOCK)
  assert.ok(ref.slice(0, 640).every((v) => v === 0))
  assert.ok(ref.slice(960, 1600).every((v) => v === 0))
  assert.equal(f.stats.gapSamples, 640 - 320 + (1600 - 960))
  assert.equal(f.stats.trimmedSamples, 0)
})

test('feeder: contiguous frames stay contiguous through timer jitter within the tolerance', () => {
  const f = new ReferenceFeeder()
  const ref: number[] = []
  ref.push(...f.mic(BLOCK, 20))
  // 0.5 ms late then 0.5 ms early: rounding noise, not a gap or an overlap.
  f.render(filled(BLOCK, 1), 40)
  f.render(filled(BLOCK, 2), 60.5)
  f.render(filled(BLOCK, 3), 79.5)
  for (let t = 40; t <= 120; t += 20) ref.push(...f.mic(BLOCK, t))
  assert.equal(ref.indexOf(1), 640)
  assert.equal(ref.indexOf(2), 960)
  assert.equal(ref.indexOf(3), 1280)
  assert.equal(f.stats.trimmedSamples, 0)
})

test('feeder: no drift across replies, flushes and stalls when fed by the real pacer', () => {
  const clock = new FakeClock()
  const f = new ReferenceFeeder()
  const ref: number[] = []
  // The mic delivers a block every 20 ms from t=0, so mic sample 0 is t=0... once the first block
  // is in; frames written before that are dropped, as there is nothing yet to cancel them from.
  clock.every(20, () => ref.push(...f.mic(BLOCK, clock.now())))
  const written: { at: number; frame: Float32Array }[] = []
  const pacer = new OutputPacer(
    {
      write: (frame, at) => {
        const x = new Float32Array(frame.length >> 1)
        for (let i = 0; i < x.length; i++) x[i] = frame.readInt16LE(i * 2) / 32768
        written.push({ at, frame: x })
        f.render(x, at)
        return true
      }
    },
    clock,
    { rate: AEC_RATE, frameMs: 20, writeAheadMs: 60, tickMs: 10, latencyMs: 20 }
  )
  let serial = 0
  // Distinct, non-zero samples, so every frame's position in the reference can be checked.
  const reply = (ms: number) => {
    const b = Buffer.alloc((AEC_RATE * ms) / 1000 * 2)
    for (let i = 0; i < b.length / 2; i++) b.writeInt16LE(((++serial % 30000) + 1) * (i % 2 ? 1 : -1), i * 2)
    pacer.push(b)
  }
  clock.advance(47)
  reply(1000)
  clock.advance(300)
  pacer.flush() // barge-in: the rest of the reply never plays
  clock.advance(733)
  reply(510) // not a whole number of frames: the tail goes out padded
  clock.advance(1900)
  reply(200)
  clock.advance(17)
  reply(300) // straight after: contiguous with the one before
  clock.advance(3000)
  assert.ok(written.length > 40, `${written.length} frames written`)
  for (const { at, frame } of written) {
    const idx = Math.round(at * 16)
    const got = ref.slice(idx, idx + frame.length)
    assert.deepEqual(got, Array.from(frame), `frame at ${at} ms is not at index ${idx}`)
  }
  // Everything that is not a played frame is silence.
  const played = new Set<number>()
  for (const { at, frame } of written) for (let i = 0; i < frame.length; i++) played.add(Math.round(at * 16) + i)
  assert.ok(ref.every((v, i) => played.has(i) || v === 0))
  assert.equal(f.stats.trimmedSamples, 0)
  assert.equal(f.stats.overflowSamples, 0)
  assert.ok(f.stats.gapSamples > 0)
})

test('feeder: lost mic samples re-anchor after a window instead of leaving the reference early', () => {
  const f = new ReferenceFeeder()
  for (let t = 20; t <= 1000; t += 20) f.mic(BLOCK, t)
  assert.equal(f.anchor(), 0)
  // An xrun: 100 ms of mic samples never arrive, so every later block is 100 ms "late".
  for (let t = 1120; t <= 2500; t += 20) f.mic(BLOCK, t)
  assert.equal(f.stats.reanchors, 1)
  assert.equal(f.anchor(), 100)
})

test('feeder: the pre-delay places the reference later by exactly that much', () => {
  const f = new ReferenceFeeder({ preDelayMs: 50 })
  const ref: number[] = []
  ref.push(...f.mic(BLOCK, 20))
  f.render(filled(BLOCK, 1), 40)
  for (let t = 40; t <= 140; t += 20) ref.push(...f.mic(BLOCK, t))
  assert.equal(ref.indexOf(1), (40 + 50) * 16)
})

test('resampler: 24k -> 16k -> 24k keeps a tone, at exact frame sizes', () => {
  const down = new StreamResampler(2, 3)
  const up = new StreamResampler(3, 2)
  const out: number[] = []
  for (let k = 0; k < 50; k++) {
    const x = new Float32Array(480)
    for (let i = 0; i < 480; i++) x[i] = 0.5 * Math.sin((2 * Math.PI * 440 * (k * 480 + i)) / 24000)
    const d = down.process(x)
    assert.equal(d.length, 320)
    const u = up.process(d)
    assert.equal(u.length, 480)
    out.push(...u)
  }
  const tail = out.slice(-4800)
  const rms = Math.sqrt(tail.reduce((s, v) => s + v * v, 0) / tail.length)
  assert.ok(Math.abs(rms - 0.5 / Math.SQRT2) < 0.02, `rms ${rms}`)
})

test('canceller: hands the engine mic and reference of equal length, and returns whole frames', () => {
  const calls: { mic: number; ref: number }[] = []
  const engine: Aec3Engine = {
    latencySamples: 0,
    cancel: (mic, reference) => (calls.push({ mic: mic.length, ref: reference.length }), mic),
    stats: () => ({ delayMs: 120, erleDb: 20, referenceShort: 0, errors: 0 }),
    destroy: () => undefined
  }
  const c = new Aec3Canceller(engine)
  c.render(Buffer.alloc(960), 40)
  for (let t = 20; t <= 200; t += 20) assert.equal(c.capture(Buffer.alloc(960), t).length, 960)
  assert.ok(calls.every((x) => x.mic === 320 && x.ref === 320))
  assert.equal(c.stats().frames, 10)
  assert.equal(c.stats().delayMs, 120)
})

// ------------------------------------------------------------ the real wasm

function rng(seed: number) {
  let s = seed >>> 0
  return () => {
    s += 0x6d2b79f5
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5
  }
}

// Speech-ish: low-passed noise with a syllable-rate envelope.
function farEnd(n: number, rate: number, seed: number): Float32Array {
  const r = rng(seed)
  const x = new Float32Array(n)
  let lp = 0
  for (let i = 0; i < n; i++) {
    lp = 0.7 * lp + 0.3 * r()
    const env = 0.5 + 0.5 * Math.sin((2 * Math.PI * 4 * i) / rate)
    x[i] = 0.6 * lp * env
  }
  return x
}

const toPcm = (x: Float32Array) => {
  const b = Buffer.alloc(x.length * 2)
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i] * 32768))), i * 2)
  return b
}
const energy = (b: Buffer) => {
  let s = 0
  for (let i = 0; i < b.length; i += 2) s += (b.readInt16LE(i) / 32768) ** 2
  return s
}

test('real AEC3: a delayed, attenuated echo with a reverb tail is strongly cancelled', async () => {
  const rate = 24000
  const frame = 480
  const seconds = 10
  const n = rate * seconds
  const echoDelay = Math.round(0.12 * rate)
  // Two replies with 1.5 s of nothing between them, where the pacer would send no frames at all.
  const far = farEnd(n, rate, 7)
  const silentFrom = 4 * rate
  const silentTo = 5.5 * rate
  far.fill(0, silentFrom, silentTo)
  far.fill(0, 0, rate / 2)
  const mic = new Float32Array(n)
  const noise = rng(3)
  const taps = [
    [0, 0.5],
    [37, 0.2],
    [151, -0.12],
    [433, 0.06]
  ]
  for (let i = 0; i < n; i++) {
    let e = 0
    for (const [d, g] of taps) {
      const j = i - echoDelay - d
      if (j >= 0) e += g * far[j]
    }
    mic[i] = e + 0.0005 * noise()
  }
  const aec = await createAec3()
  let echoIn = 0
  let echoOut = 0
  for (let k = 0; k * frame < n; k++) {
    const t = (k * frame * 1000) / rate
    // The pacer writes up to 60 ms ahead of when a frame sounds; nothing at all while silent.
    const ahead = k + 3
    const a0 = ahead * frame
    if (a0 + frame <= n && (a0 < silentFrom || a0 >= silentTo) && a0 >= rate / 2)
      aec.render(toPcm(far.subarray(a0, a0 + frame)), (a0 * 1000) / rate)
    const inPcm = toPcm(mic.subarray(k * frame, (k + 1) * frame))
    const outPcm = aec.capture(inPcm, t + 20)
    assert.equal(outPcm.length, inPcm.length)
    // Score the second reply only: by then AEC3 has converged, and this is after the silent gap
    // the feeder had to fill, so a misplaced reference would show up here.
    if (k * frame > 6.5 * rate) {
      echoIn += energy(inPcm)
      echoOut += energy(outPcm)
    }
  }
  const s = aec.stats()
  aec.close()
  const erle = 10 * Math.log10(echoIn / Math.max(echoOut, 1e-12))
  assert.ok(erle > 20, `ERLE ${erle.toFixed(1)} dB, stats ${JSON.stringify(s)}`)
  assert.ok(s.delayMs !== null && Math.abs(s.delayMs - 120) <= 12, `delay ${s.delayMs}`)
  assert.equal(s.referenceShort, 0)
  assert.equal(s.trimmedSamples, 0)
})

test('real AEC3: with nothing played, the mic passes through at its own level', async () => {
  const rate = 24000
  const near = farEnd(rate * 3, rate, 11)
  const aec = await createAec3()
  let inE = 0
  let outE = 0
  for (let k = 0; (k + 1) * 480 <= near.length; k++) {
    const inPcm = toPcm(near.subarray(k * 480, (k + 1) * 480))
    const out = aec.capture(inPcm, (k + 1) * 20)
    if (k > 50) {
      inE += energy(inPcm)
      outE += energy(out)
    }
  }
  aec.close()
  const db = 10 * Math.log10(outE / inE)
  assert.ok(Math.abs(db) < 2, `near-end level changed by ${db.toFixed(1)} dB`)
})

test('reduction meter: mic against cleaned mic while playing and for the echo tail, then reset', () => {
  const m = new ReductionMeter(1000, 300) // 1 kHz so blocks are easy to count
  const block = (v: number) => new Float32Array(100).fill(v)
  m.add(block(0.5), block(0), block(0.5)) // nothing playing: not counted
  m.add(block(0.5), block(0.2), block(0.05)) // playing: 20 dB cut
  for (let i = 0; i < 3; i++) m.add(block(0.5), block(0), block(0.05)) // the 300 ms tail
  m.add(block(0.5), block(0), block(0.5)) // past the tail: not counted
  const r = m.take()
  assert.equal(Math.round(r.db ?? 0), 20)
  assert.equal(r.seconds, 0.4)
  assert.deepEqual(m.take(), { db: null, seconds: 0 })
})
