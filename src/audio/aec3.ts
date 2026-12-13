// WebRTC AEC3 (wasm) behind the backend's EchoCanceller seam. The backend runs at 24 kHz; AEC3
// only runs at 16 or 48 kHz, and 16 kHz did as well as 48 kHz in the offline benchmark, so both
// streams are resampled 24k -> 16k and the cleaned mic goes back up to 24k for the server.
import type { EchoCanceller } from './backend'

export const AEC_RATE = 16000

// Windowed-sinc rational resampler that streams: `process` can be fed any chunk sizes and returns
// exactly the outputs the input so far determines. It runs a fixed `half` input samples behind
// its input so every output has its full filter support; the mic and the reference go through the
// same 24k -> 16k filter, so that lag is equal on both and doesn't move the echo delay.
export class StreamResampler {
  private readonly weights: Float32Array[]
  private hist: Float32Array
  private inCount = 0
  private outCount = 0

  constructor(
    private readonly up: number,
    private readonly down: number,
    private readonly half = 16
  ) {
    const fc = Math.min(1, up / down) * 0.95
    this.weights = []
    for (let p = 0; p < up; p++) {
      const frac = p / up
      const w = new Float32Array(2 * half)
      for (let j = 0; j < 2 * half; j++) {
        const d = frac + half - 1 - j
        const sinc = d === 0 ? fc : Math.sin(Math.PI * d * fc) / (Math.PI * d)
        w[j] = sinc * (0.5 + 0.5 * Math.cos((Math.PI * d) / half))
      }
      this.weights.push(w)
    }
    this.hist = new Float32Array(2 * half)
  }

  process(x: Float32Array): Float32Array {
    const H = 2 * this.half
    const ext = new Float32Array(H + x.length)
    ext.set(this.hist)
    ext.set(x, H)
    const base = this.inCount - H
    const total = this.inCount + x.length
    const n = Math.max(0, Math.floor((total * this.up) / this.down) - this.outCount)
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) {
      const m = this.outCount + i
      const p = (m * this.down) % this.up
      const k0 = (m * this.down - p) / this.up - H + 1 - base
      const w = this.weights[p]
      let s = 0
      for (let j = 0; j < H; j++) s += ext[k0 + j] * w[j]
      out[i] = s
    }
    this.outCount += n
    this.inCount = total
    this.hist = ext.slice(ext.length - H)
    return out
  }

  // Forget the history (a reply after silence starts from silence, not from the last reply's tail).
  reset(): void {
    this.hist.fill(0)
  }
}

export type FeederOptions = {
  rate?: number
  // Places the reference this much later than its due time: for an output whose own latency (a TV
  // doing picture processing) would put the echo past AEC3's delay search.
  preDelayMs?: number
  // Render frames within this of where the timeline already ends are taken as contiguous, so
  // rounding and timer jitter don't sprinkle tiny gaps and overlaps through a reply.
  toleranceMs?: number
  // How fast the mic's clock anchor may drift later on its own (the sound card and the system clock
  // never run at quite the same rate), and how far it jumps at once after the mic lost samples.
  driftPpm?: number
  stepMs?: number
  windowMs?: number
  maxAheadMs?: number
}

export type FeederStats = {
  // Zero samples written into gaps between render frames (silence, between replies, underruns).
  gapSamples: number
  // Render samples dropped because they overlapped what was already placed, or were already late.
  trimmedSamples: number
  // Render samples dropped because the mic stopped consuming and the queue hit its cap.
  overflowSamples: number
  // Times the mic anchor jumped (lost mic samples, a stall).
  reanchors: number
}

// The reference for AEC3 as one continuous stream, sample for sample beside the mic.
//
// The wasm wrapper pairs reference and mic by sample count alone. Hand it each render frame as it
// comes and every silence between replies, every flush and every stall would close up, so the
// reference would slide earlier against the mic by the length of every gap, and the delay AEC3 had
// locked onto would be wrong after each reply. So each render frame goes to the reference index
// its due time (`at`) maps to, with zeros in between, and the mic takes exactly as many reference
// samples as it has mic samples.
//
// The mapping: mic sample j was captured at T0 + j/rate. T0 is the tightest bound the arrivals give
// (arrival - samples so far, minimised), so estimated capture times are never earlier than the real
// ones and the echo always lands at or after its reference, which is the side AEC3 can handle.
export class ReferenceFeeder {
  readonly stats: FeederStats = { gapSamples: 0, trimmedSamples: 0, overflowSamples: 0, reanchors: 0 }
  private readonly rate: number
  private readonly preDelayMs: number
  private readonly tol: number
  private readonly driftPerMs: number
  private readonly stepMs: number
  private readonly windowMs: number
  private readonly maxAhead: number
  private chunks: Float32Array[] = []
  // Absolute reference indices: `base` is the next sample the mic takes, `end` is one past the
  // last one placed. end >= base always.
  private base = 0
  private end = 0
  private micCount = 0
  private t0: number | null = null
  private windowStart = 0
  private windowMin = Infinity

  constructor(opts: FeederOptions = {}) {
    this.rate = opts.rate ?? AEC_RATE
    this.preDelayMs = opts.preDelayMs ?? 0
    this.tol = Math.round(((opts.toleranceMs ?? 2) * this.rate) / 1000)
    this.driftPerMs = (opts.driftPpm ?? 200) / 1e6
    this.stepMs = opts.stepMs ?? 30
    this.windowMs = opts.windowMs ?? 1000
    this.maxAhead = Math.round(((opts.maxAheadMs ?? 2000) * this.rate) / 1000)
  }

  // Clock time (ms) of mic sample 0, once a mic block has arrived.
  anchor(): number | null {
    return this.t0
  }

  queued(): number {
    return this.end - this.base
  }

  // Render samples (at `rate`) due to start sounding at clock time `at`.
  render(samples: Float32Array, at: number): void {
    if (this.t0 === null) return // no mic yet: nothing for this to be cancelled from
    let idx = Math.round(((at + this.preDelayMs - this.t0) * this.rate) / 1000)
    let src = samples
    if (idx < this.end - this.tol) {
      const cut = Math.min(src.length, this.end - idx)
      this.stats.trimmedSamples += cut
      src = src.subarray(cut)
      idx += cut
      if (!src.length) return
    }
    if (idx > this.end + this.tol) {
      const gap = idx - this.end
      if (this.end - this.base + gap > this.maxAhead) {
        this.stats.overflowSamples += src.length
        return
      }
      this.chunks.push(new Float32Array(gap))
      this.end += gap
      this.stats.gapSamples += gap
    }
    if (this.end - this.base + src.length > this.maxAhead) {
      this.stats.overflowSamples += src.length
      return
    }
    this.chunks.push(src)
    this.end += src.length
  }

  // A block of `n` mic samples (at `rate`) arrived at clock time `at`: the reference for exactly
  // those samples, zeros wherever nothing was played.
  mic(n: number, at: number): Float32Array {
    this.micCount += n
    this.track(at - (this.micCount * 1000) / this.rate, at)
    const out = new Float32Array(n)
    let filled = 0
    while (filled < n && this.chunks.length) {
      const head = this.chunks[0]
      const k = Math.min(head.length, n - filled)
      out.set(head.subarray(0, k), filled)
      filled += k
      if (k === head.length) this.chunks.shift()
      else this.chunks[0] = head.subarray(k)
    }
    this.base += n
    if (this.end < this.base) this.end = this.base
    return out
  }

  private track(obs: number, at: number): void {
    if (this.t0 === null) {
      this.t0 = obs
      this.windowStart = at
      this.windowMin = obs
      return
    }
    // A new lowest bound is the better estimate straight away; this is what settles the first
    // second, when the first block's arrival was itself late.
    if (obs < this.t0) this.t0 = obs
    this.windowMin = Math.min(this.windowMin, obs)
    if (at - this.windowStart < this.windowMs) return
    const lag = this.windowMin - this.t0
    if (lag > this.stepMs) {
      // A whole window whose every block came in later than the anchor allows: the mic lost
      // samples (an xrun) and its count is behind for good. Jump rather than creep, or the
      // reference would sit that far ahead of the echo until the drift allowance caught up.
      this.t0 = this.windowMin
      this.stats.reanchors++
    } else if (lag > 0) {
      this.t0 += Math.min(lag, (at - this.windowStart) * this.driftPerMs)
    }
    this.windowStart = at
    this.windowMin = Infinity
  }
}

// The slice of the wasm package used here, so tests can drive the feeder logic with a fake.
export interface Aec3Engine {
  readonly latencySamples: number
  cancel(mic: Float32Array, reference: Float32Array, out?: Float32Array): Float32Array
  stats(): { delayMs: number | null; erleDb: number | null; referenceShort: number; errors: number }
  destroy(): void
}

// How much quieter the cleaned mic is than the raw mic while something plays (and for an echo's
// tail after), measured directly. AEC3's own ERLE reading is a conservative internal estimate: a
// recording that measured 25-30 dB here had it at 0.2-7 dB.
export class ReductionMeter {
  private micE = 0
  private cleanE = 0
  private n = 0
  private count = 0
  private lastActive = -Infinity

  constructor(
    private readonly rate = AEC_RATE,
    private readonly tailMs = 300
  ) {}

  add(mic: Float32Array, ref: Float32Array, clean: Float32Array): void {
    let er = 0
    for (let i = 0; i < ref.length; i++) er += ref[i] * ref[i]
    this.count += mic.length
    if (ref.length && er / ref.length > 1e-6) this.lastActive = this.count
    if (this.count - this.lastActive > (this.tailMs * this.rate) / 1000) return
    for (let i = 0; i < mic.length; i++) this.micE += mic[i] * mic[i]
    for (let i = 0; i < clean.length; i++) this.cleanE += clean[i] * clean[i]
    this.n += mic.length
  }

  // Since the last call: the reduction in dB (null when nothing played) and how many seconds it covers.
  take(): { db: number | null; seconds: number } {
    const db = this.n && this.micE > 0 ? 10 * Math.log10(this.micE / Math.max(this.cleanE, 1e-12)) : null
    const seconds = this.n / this.rate
    this.micE = this.cleanE = this.n = 0
    return { db, seconds }
  }
}

export type Aec3Stats = {
  delayMs: number | null
  erleDb: number | null
  // Measured over the playback since the last stats() call (see ReductionMeter).
  measuredDb?: number | null
  measuredSeconds?: number
  frames: number
  referenceShort: number
  errors: number
} & FeederStats

export type Aec3Options = FeederOptions & { inputRate?: number }

function toFloat(pcm: Buffer): Float32Array {
  const n = pcm.length >> 1
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = pcm.readInt16LE(i * 2) / 32768
  return out
}

function toPcm(x: Float32Array, samples: number): Buffer {
  const b = Buffer.alloc(samples * 2)
  const n = Math.min(samples, x.length)
  // Short at the very start only (the resamplers' lag): left-pad with silence so every frame keeps
  // its size.
  const off = samples - n
  for (let i = 0; i < n; i++) {
    const v = Math.round(x[i] * 32768)
    b.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, (off + i) * 2)
  }
  return b
}

// Sees each block exactly as AEC3 does, at 16 kHz: the mic, the reference placed beside it, and
// the cleaned mic. For recording a session to study the canceller offline.
export type Aec3Tap = (mic: Float32Array, reference: Float32Array, clean: Float32Array) => void

export class Aec3Canceller implements EchoCanceller {
  tap: Aec3Tap | null = null
  private readonly meter = new ReductionMeter()
  private readonly feeder: ReferenceFeeder
  private readonly micDown: StreamResampler
  private readonly refDown: StreamResampler
  private readonly micUp: StreamResampler
  private readonly rate: number
  private readonly tolMs: number
  private renderEnd = -Infinity
  private frames = 0
  private failures = 0
  private closed = false
  private pending: Float32Array = new Float32Array(0)

  constructor(
    private readonly engine: Aec3Engine,
    opts: Aec3Options = {}
  ) {
    const rate = opts.inputRate ?? 24000
    const g = gcd(rate, AEC_RATE)
    this.feeder = new ReferenceFeeder({ ...opts, rate: AEC_RATE })
    this.micDown = new StreamResampler(AEC_RATE / g, rate / g)
    this.refDown = new StreamResampler(AEC_RATE / g, rate / g)
    this.micUp = new StreamResampler(rate / g, AEC_RATE / g)
    this.rate = rate
    this.tolMs = opts.toleranceMs ?? 2
  }

  render(frame: Buffer, at: number): void {
    if (this.closed) return
    // After silence the reference resumes from silence: the previous reply's tail must not smear
    // into the first milliseconds of this one.
    if (at > this.renderEnd + this.tolMs) this.refDown.reset()
    this.renderEnd = at + ((frame.length >> 1) * 1000) / this.rate
    this.feeder.render(this.refDown.process(toFloat(frame)), at)
  }

  capture(frame: Buffer, at: number): Buffer {
    if (this.closed) return frame
    const samples = frame.length >> 1
    const mic16 = this.micDown.process(toFloat(frame))
    const ref16 = this.feeder.mic(mic16.length, at)
    let clean16: Float32Array
    try {
      clean16 = this.engine.cancel(mic16, ref16)
    } catch {
      // This runs inside the mic's data handler: a throw here would take the session down over
      // one bad frame. Pass the raw mic through instead; `errors` makes it visible.
      this.failures++
      clean16 = mic16
    }
    this.frames++
    this.meter.add(mic16, ref16, clean16)
    if (this.tap) {
      try {
        this.tap(mic16, ref16, clean16)
      } catch {
        this.tap = null
      }
    }
    const up = this.micUp.process(clean16)
    // The up-resampler can be a sample off a frame's size when the size isn't a multiple of the
    // rate ratio; carry the remainder so the stream stays continuous.
    const all = this.pending.length ? concat(this.pending, up) : up
    const take = Math.min(samples, all.length)
    this.pending = all.slice(take)
    return toPcm(all.subarray(0, take), samples)
  }

  // Resets the measured reduction's window: call it once per report.
  stats(): Aec3Stats {
    const s = this.closed ? { delayMs: null, erleDb: null, referenceShort: 0, errors: 0 } : this.engine.stats()
    const m = this.meter.take()
    return {
      delayMs: s.delayMs,
      erleDb: s.erleDb,
      measuredDb: m.db,
      measuredSeconds: m.seconds,
      frames: this.frames,
      referenceShort: s.referenceShort,
      errors: s.errors + this.failures,
      ...this.feeder.stats
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.engine.destroy()
  }
}

function concat(a: Float32Array, b: Float32Array): Float32Array {
  const o = new Float32Array(a.length + b.length)
  o.set(a)
  o.set(b, a.length)
  return o
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a
}

// Loads the vendored wasm (vendor/, inside the plugin folder, so it is part of what Orca hashes and
// approves) and builds a canceller. Imported lazily: with echo cancellation off, or if the wasm
// can't load, the worker still starts.
export async function createAec3(opts: Aec3Options & { noiseSuppression?: boolean } = {}): Promise<Aec3Canceller> {
  const mod = await import('../../vendor/wasm-webrtc-audio-processing/node.js')
  const engine = mod.create({ sampleRate: AEC_RATE, noiseSuppression: opts.noiseSuppression ?? false })
  return new Aec3Canceller(engine, opts)
}
