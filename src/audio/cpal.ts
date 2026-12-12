// Native audio on any OS through the cpal sidecar (bin/<platform>-<arch>/orca-voice-audio): the
// default on macOS and Windows, opt-in on Linux (ORCA_VOICE_AUDIO_BACKEND=cpal). The sidecar does
// device I/O only; echo cancellation stays here, behind the same seam as with pw-cat.
//
// Playback: the queue lives here, so flush() is exact and immediate, and the sidecar is kept fed
// only `writeAheadMs` ahead, counted in samples it hasn't yet handed to the device (not by the
// clock, so the device's clock drifting against ours can't build up a backlog). The sidecar
// reports each run of samples it hands to the device with the time they will be heard; that is
// when they go to the AEC's `render`, with an exact `at`, and when `played` is counted.
//
// Capture: the sidecar sends fixed-size frames stamped with their capture time; `at` for the
// AEC's `capture` is the frame's end, the same instant pw-cat's arrival time approximates.
import { spawn } from 'node:child_process'
import {
  Emitter,
  realClock,
  type AudioBackend,
  type AudioDevices,
  type AudioEvents,
  type AudioStartOptions,
  type Clock,
  type EchoCanceller
} from './backend'
import { ClockMap, FrameDecoder, encodeFrame, ensureExecutable, sidecarPath, type SidecarHello, type SidecarMessage } from './sidecar'

// The slice of ChildProcess used here, so tests can stand in a fake.
export interface SidecarProc {
  stdin: { write(b: Buffer): boolean; end(): unknown; on(event: 'drain' | 'error', cb: (...a: any[]) => void): unknown } | null
  stdout: { on(event: 'data', cb: (b: Buffer) => void): unknown } | null
  exitCode: number | null
  on(event: 'exit' | 'error', cb: (...a: any[]) => void): unknown
  kill(signal?: 'SIGTERM' | 'SIGKILL'): unknown
}

export type SidecarSpawn = (file: string, args: string[]) => SidecarProc

export type CpalOptions = {
  frameMs?: number
  writeAheadMs?: number
  tickMs?: number
  startTimeoutMs?: number
  spawn?: SidecarSpawn
  // Resolves the binary (and makes sure it can run); throws with a message for the user.
  locate?: () => Promise<string>
  clock?: Clock
  log?: (line: string) => void
}

const defaultSpawn: SidecarSpawn = (file, args) =>
  spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }) as unknown as SidecarProc

const defaultLocate = async (): Promise<string> => {
  const path = sidecarPath()
  await ensureExecutable(path)
  return path
}

// Samples written to the sidecar and not yet reported back, oldest first, so a 'C' can hand the
// AEC exactly the samples it names.
class SentQueue {
  private chunks: Buffer[] = []
  head = 0 // stream index of the first byte pair in chunks[0]
  private bytes = 0

  push(b: Buffer): void {
    this.chunks.push(b)
    this.bytes += b.length
  }

  samples(): number {
    return this.bytes >> 1
  }

  take(samples: number): Buffer {
    let need = Math.min(samples, this.samples()) * 2
    const parts: Buffer[] = []
    while (need > 0) {
      const c = this.chunks[0]
      if (c.length <= need) {
        parts.push(c)
        this.chunks.shift()
        need -= c.length
      } else {
        parts.push(c.subarray(0, need))
        this.chunks[0] = c.subarray(need)
        need = 0
      }
    }
    const out = parts.length === 1 ? parts[0] : Buffer.concat(parts)
    this.bytes -= out.length
    this.head += out.length >> 1
    return out
  }
}

export class CpalBackend implements AudioBackend {
  private readonly events = new Emitter<AudioEvents>()
  private readonly clock: Clock
  private readonly spawnProc: SidecarSpawn
  private readonly locate: () => Promise<string>
  private readonly log: (line: string) => void
  private readonly frameMs: number
  private readonly writeAheadMs: number
  private readonly tickMs: number
  private readonly startTimeoutMs: number
  private proc: SidecarProc | null = null
  private aec: EchoCanceller | undefined
  private rate = 24000
  private frameBytes = 960
  private readonly time = new ClockMap()
  // Playback.
  private queue: Buffer[] = []
  private queuedBytes = 0
  private readonly sent = new SentQueue()
  private inflight: { end: number; samples: number }[] = []
  private played = 0
  private blocked = false
  private cancelTimer: (() => void) | null = null
  private stopped = false
  private ended = false
  private hello: ((h: SidecarHello) => void) | null = null
  private failStart: ((err: Error) => void) | null = null

  constructor(opts: CpalOptions = {}) {
    this.clock = opts.clock ?? realClock
    this.spawnProc = opts.spawn ?? defaultSpawn
    this.locate = opts.locate ?? defaultLocate
    this.log = opts.log ?? (() => undefined)
    this.frameMs = opts.frameMs ?? 20
    // Further ahead than pw-cat's 60 ms: a flush here also empties the sidecar's queue, so the
    // margin costs nothing at barge-in and rides out a busy event loop.
    this.writeAheadMs = opts.writeAheadMs ?? 100
    this.tickMs = opts.tickMs ?? 10
    this.startTimeoutMs = opts.startTimeoutMs ?? 10000
  }

  on<E extends keyof AudioEvents>(event: E, cb: AudioEvents[E]): () => void {
    return this.events.on(event, cb)
  }

  async start({ rate, device, outputDevice, aec }: AudioStartOptions): Promise<AudioDevices> {
    this.rate = rate
    this.aec = aec
    this.frameBytes = Math.round((rate * this.frameMs) / 1000) * 2
    const file = await this.locate()
    if (this.stopped) return { input: null, output: null }
    const args = ['run', '--rate', String(rate), '--frame-ms', String(this.frameMs), '--input', device, '--output', outputDevice || '']
    const p = this.spawnProc(file, args)
    this.proc = p
    const helloP = new Promise<SidecarHello>((resolve, reject) => {
      this.hello = resolve
      this.failStart = reject
    })
    const decoder = new FrameDecoder(
      (m) => this.onMessage(m),
      (why) => this.log(`audio helper: ${why}`)
    )
    p.stdout?.on('data', (chunk: Buffer) => decoder.push(chunk))
    p.stdin?.on('error', () => undefined)
    p.stdin?.on('drain', () => {
      this.blocked = false
      this.pump()
    })
    p.on('exit', (code: number | null) => this.gone(`Audio helper stopped (exit ${code})`))
    p.on('error', (err: Error) => this.gone(`Audio helper failed to start: ${err.message}`))
    const timeout = new Promise<never>((_, reject) => {
      const cancel = this.clock.every(this.startTimeoutMs, () => {
        cancel()
        reject(new Error('audio helper did not open the devices in time'))
      })
      void helloP.finally(cancel).catch(() => undefined)
    })
    let h: SidecarHello
    try {
      h = await Promise.race([helloP, timeout])
    } catch (err) {
      this.stop()
      throw err
    }
    for (const [dir, d, want] of [
      ['mic', h.input, device],
      ['speaker', h.output, outputDevice || device]
    ] as const) {
      if (want && d && !d.matched) this.log(`no ${dir} matching "${want}"; using the default, ${d.name}`)
    }
    return { input: h.input?.name ?? null, output: h.output?.name ?? null }
  }

  play(pcm: Buffer): void {
    if (this.stopped || !pcm.length) return
    this.queue.push(pcm)
    this.queuedBytes += pcm.length
    this.pump()
  }

  flush(): number {
    const dropped = (this.queuedBytes >> 1) + this.sent.samples()
    this.queue = []
    this.queuedBytes = 0
    if (this.sent.samples() > 0) this.send('F')
    this.updateTimer()
    return dropped
  }

  playedSamples(): number {
    return this.played
  }

  queuedSamples(): number {
    return (this.queuedBytes >> 1) + this.sent.samples()
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.queue = []
    this.queuedBytes = 0
    this.inflight = []
    this.cancelTimer?.()
    this.cancelTimer = null
    const p = this.proc
    this.proc = null
    if (p) {
      this.send('Q', undefined, p)
      p.stdin?.end()
      p.kill()
    }
    this.failStart?.(new Error('stopped'))
    this.aec?.close?.()
  }

  private send(type: string, payload?: Buffer, p: SidecarProc | null = this.proc): boolean {
    if (!p?.stdin) return true
    try {
      return p.stdin.write(encodeFrame(type, payload))
    } catch {
      return true
    }
  }

  // Keep the sidecar `writeAheadMs` ahead of what it has handed to the device. A short tail is
  // held back while the sidecar still has audio, in case the rest of the reply is right behind
  // it; once the sidecar has run dry (or a tick passed) it goes as it is.
  private pump(fromTimer = false): void {
    if (this.stopped || !this.proc) return
    const ahead = Math.round((this.rate * this.writeAheadMs) / 1000)
    while (!this.blocked && this.queuedBytes >= 2 && this.sent.samples() < ahead) {
      let bytes = Math.min(this.frameBytes, this.queuedBytes & ~1)
      if (bytes < this.frameBytes && !fromTimer && this.sent.samples() > 0) break
      const chunk = this.take(bytes)
      bytes = chunk.length
      this.sent.push(chunk)
      if (!this.send('P', chunk)) this.blocked = true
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

  private tick(): void {
    const now = this.clock.now()
    let retired = 0
    while (this.inflight.length && this.inflight[0].end <= now) retired += this.inflight.shift()!.samples
    if (retired) {
      this.played += retired
      this.events.emit('played', retired, this.played)
    }
    this.pump(true)
  }

  // Tick only while there is something to send or to count.
  private updateTimer(): void {
    const busy = this.queuedBytes >= 2 || this.inflight.length > 0
    if (busy && !this.cancelTimer && !this.stopped) this.cancelTimer = this.clock.every(this.tickMs, () => this.tick())
    else if (!busy && this.cancelTimer) {
      this.cancelTimer()
      this.cancelTimer = null
    }
  }

  private onMessage(m: SidecarMessage): void {
    if (this.stopped) return
    if ('nowUs' in m) this.time.observe(m.nowUs, this.clock.now())
    switch (m.type) {
      case 'hello':
        this.hello?.(m.hello)
        this.hello = null
        this.failStart = null
        return
      case 'mic': {
        if (m.pcm.length !== this.frameBytes) return
        const at = this.time.toLocal(m.capturedUs) + this.frameMs
        const frame = this.aec ? this.aec.capture(m.pcm, at) : m.pcm
        this.events.emit('mic', frame)
        return
      }
      case 'consumed': {
        // Anything before `first` was dropped without a 'D' reaching us first (it can't, as both
        // come down one ordered pipe, but don't let one slip break every later 'C').
        if (m.first > this.sent.head) this.sent.take(m.first - this.sent.head)
        const pcm = this.sent.take(m.count)
        const at = this.time.toLocal(m.dueUs)
        if (pcm.length) this.aec?.render(pcm, at)
        this.inflight.push({ end: at + ((pcm.length >> 1) * 1000) / this.rate, samples: pcm.length >> 1 })
        this.pump()
        return
      }
      case 'dropped':
        this.sent.take(m.count)
        this.pump()
        return
      case 'error':
        if (m.fatal || m.scope === 'fatal') {
          if (this.failStart) this.failStart(new Error(m.message))
          else this.gone(m.message)
        } else this.log(`audio ${m.scope}: ${m.message}`)
        return
      case 'log':
        this.log(`audio helper: ${m.line}`)
        return
    }
  }

  private gone(reason: string): void {
    if (this.failStart) {
      this.failStart(new Error(reason))
      this.failStart = null
      this.hello = null
      return
    }
    if (this.stopped || this.ended) return
    this.ended = true
    this.events.emit('ended', reason)
  }
}
