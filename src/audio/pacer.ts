import type { Clock } from './backend'

export type PacerOptions = {
  rate: number
  // Size of each write to the device.
  frameMs: number
  // How far ahead of real time to keep the device fed. This bounds what a flush can't take back,
  // and must cover the device's own read size plus timer jitter, or playback stutters.
  writeAheadMs: number
  tickMs: number
  // The device's buffering after a write, so `played` means heard rather than handed over.
  latencyMs: number
}

export interface PacerSink {
  // `at` is when the frame is due to start sounding (before device latency). Return false for
  // backpressure; writing resumes on `resume()`.
  write(frame: Buffer, at: number): boolean
}

// Holds playback audio in Node and releases it to the device on a clock, a frame at a time, only
// a little ahead of real time. With everything piped straight in, the device's buffer held the
// whole reply, so the only way to stop it was to kill the player, and nothing knew which samples
// had actually been heard.
export class OutputPacer {
  private queue: Buffer[] = []
  private queuedBytes = 0
  private inflight: { end: number; samples: number }[] = []
  private writtenUntil = -Infinity
  private played = 0
  private blocked = false
  private cancelTimer: (() => void) | null = null
  private readonly frameBytes: number

  constructor(
    private readonly sink: PacerSink,
    private readonly clock: Clock,
    private readonly opts: PacerOptions,
    private readonly onPlayed: (samples: number, total: number) => void = () => undefined
  ) {
    this.frameBytes = Math.max(2, Math.round((opts.rate * opts.frameMs) / 1000) * 2)
  }

  push(pcm: Buffer): void {
    if (!pcm.length) return
    this.queue.push(pcm)
    this.queuedBytes += pcm.length
    // Write straight away rather than on the next tick: the first frames of a reply (or an ack)
    // shouldn't wait for the timer.
    this.tick()
  }

  flush(): number {
    const dropped = this.queuedBytes >> 1
    this.queue = []
    this.queuedBytes = 0
    this.updateTimer()
    return dropped
  }

  resume(): void {
    if (!this.blocked) return
    this.blocked = false
    this.tick()
  }

  playedSamples(): number {
    return this.played
  }

  queuedSamples(): number {
    return this.queuedBytes >> 1
  }

  // Written to the device, not yet counted as played.
  inflightSamples(): number {
    return this.inflight.reduce((n, f) => n + f.samples, 0)
  }

  // For a stopped or restarted output: what was in flight will never be heard.
  reset(): void {
    this.queue = []
    this.queuedBytes = 0
    this.inflight = []
    this.writtenUntil = -Infinity
    this.blocked = false
    this.updateTimer()
  }

  private tick(fromTimer = false): void {
    const now = this.clock.now()
    let retired = 0
    while (this.inflight.length && this.inflight[0].end + this.opts.latencyMs <= now) {
      retired += this.inflight.shift()!.samples
    }
    if (retired) {
      this.played += retired
      this.onPlayed(retired, this.played)
    }
    // An idle or starved device plays from now on, not from where the last write ended; without
    // this a gap would let a whole burst through at once.
    if (this.writtenUntil < now) this.writtenUntil = now
    const frameMs = (this.frameBytes * 500) / this.opts.rate
    while (!this.blocked && this.writtenUntil + frameMs - now <= this.opts.writeAheadMs) {
      let frame: Buffer
      let samples: number
      if (this.queuedBytes >= this.frameBytes) {
        frame = this.take(this.frameBytes)
        samples = frame.length >> 1
      } else if (fromTimer && this.queuedBytes >= 2 && this.writtenUntil <= now) {
        // A short tail, and nothing more came for a tick: send it padded with silence. Every frame
        // stays the same size (an AEC wants that), and the device only gets silence where it would
        // have run dry anyway.
        const tail = this.take(this.queuedBytes & ~1)
        frame = Buffer.alloc(this.frameBytes)
        tail.copy(frame)
        samples = tail.length >> 1
      } else break
      const at = this.writtenUntil
      this.writtenUntil += frameMs
      this.inflight.push({ end: this.writtenUntil, samples })
      if (!this.sink.write(frame, at)) this.blocked = true
    }
    this.updateTimer()
  }

  private take(bytes: number): Buffer {
    const parts: Buffer[] = []
    let need = bytes
    while (need > 0) {
      const head = this.queue[0]
      if (head.length <= need) {
        parts.push(head)
        this.queue.shift()
        need -= head.length
      } else {
        parts.push(head.subarray(0, need))
        this.queue[0] = head.subarray(need)
        need = 0
      }
    }
    this.queuedBytes -= bytes
    return parts.length === 1 ? parts[0] : Buffer.concat(parts)
  }

  // Tick only while there is something to write or to count, not 100 times a second all session.
  private updateTimer(): void {
    const busy = this.queuedBytes >= 2 || this.inflight.length > 0
    if (busy && !this.cancelTimer) this.cancelTimer = this.clock.every(this.opts.tickMs, () => this.tick(true))
    else if (!busy && this.cancelTimer) {
      this.cancelTimer()
      this.cancelTimer = null
    }
  }
}
