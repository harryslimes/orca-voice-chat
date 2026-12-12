// PipeWire through two pw-cat processes, one per direction, owned by one backend object.
import { execFile, spawn } from 'node:child_process'
import {
  Emitter,
  Reframer,
  realClock,
  type AudioBackend,
  type AudioDevices,
  type AudioEvents,
  type AudioStartOptions,
  type Clock,
  type EchoCanceller
} from './backend'
import { detectSystemEchoCancel, type SystemEchoCancel } from './echo-cancel'
import { OutputPacer } from './pacer'

// The slice of ChildProcess used here, so tests can stand in a fake.
export interface PwProc {
  stdin: { write(b: Buffer): boolean; on(event: 'drain' | 'error', cb: (...a: any[]) => void): unknown } | null
  stdout: { on(event: 'data', cb: (b: Buffer) => void): unknown } | null
  exitCode: number | null
  on(event: 'exit' | 'error', cb: (...a: any[]) => void): unknown
  kill(signal?: 'SIGTERM' | 'SIGKILL'): unknown
}

const RESPAWN_MS = 1000

export type PwSpawn = (direction: 'playback' | 'record', args: string[]) => PwProc
export type PwResolve = (kind: 'sources' | 'sinks', match: string) => Promise<string | null>
export type EchoCancelDetect = (devices: { source: string | null; sink: string | null }) => Promise<SystemEchoCancel | null>

export type PwCatOptions = {
  frameMs?: number
  writeAheadMs?: number
  tickMs?: number
  playbackLatencyMs?: number
  recordLatencyMs?: number
  spawn?: PwSpawn
  resolve?: PwResolve
  detectEchoCancel?: EchoCancelDetect
  clock?: Clock
}

const defaultSpawn: PwSpawn = (direction, args) =>
  spawn('pw-cat', args, {
    stdio: direction === 'playback' ? ['pipe', 'ignore', 'ignore'] : ['ignore', 'pipe', 'ignore']
  }) as unknown as PwProc

// The PipeWire node whose name contains `match`, skipping monitors (a sink's monitor would
// otherwise match the headset's own name when looking for its mic).
export const pwNode: PwResolve = async (kind, match) => {
  if (!match) return null
  try {
    const out = await new Promise<string>((resolve, reject) =>
      execFile('pactl', ['list', kind, 'short'], { timeout: 20000 }, (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout)))
    )
    const m = match.toLowerCase()
    const line = out
      .split('\n')
      .map((l) => l.split('\t'))
      .find((cols) => cols[1] && !cols[1].endsWith('.monitor') && cols[1].toLowerCase().includes(m))
    return line ? line[1] : null
  } catch {
    return null
  }
}

export class PwCatBackend implements AudioBackend {
  private readonly events = new Emitter<AudioEvents>()
  private readonly clock: Clock
  private readonly spawnProc: PwSpawn
  private readonly resolve: PwResolve
  private readonly detectEchoCancel: EchoCancelDetect
  private readonly frameMs: number
  private readonly writeAheadMs: number
  private readonly tickMs: number
  private readonly playbackLatencyMs: number
  private readonly recordLatencyMs: number
  private out: PwProc | null = null
  private rec: PwProc | null = null
  private pacer: OutputPacer | null = null
  private micFrames: Reframer | null = null
  private aec: EchoCanceller | undefined
  private sink: string | null = null
  private rate = 24000
  private stopped = false
  private ended = false
  private lastSpawn = -Infinity

  constructor(opts: PwCatOptions = {}) {
    this.clock = opts.clock ?? realClock
    this.spawnProc = opts.spawn ?? defaultSpawn
    this.resolve = opts.resolve ?? pwNode
    this.detectEchoCancel = opts.detectEchoCancel ?? ((d) => detectSystemEchoCancel(d))
    this.frameMs = opts.frameMs ?? 20
    // Three frames ahead of a 20 ms device read: enough to ride out a late timer, and all a
    // barge-in can't take back.
    this.writeAheadMs = opts.writeAheadMs ?? 60
    this.tickMs = opts.tickMs ?? 10
    this.playbackLatencyMs = opts.playbackLatencyMs ?? 20
    this.recordLatencyMs = opts.recordLatencyMs ?? 20
  }

  on<E extends keyof AudioEvents>(event: E, cb: AudioEvents[E]): () => void {
    return this.events.on(event, cb)
  }

  async start({ rate, device, outputDevice, aec }: AudioStartOptions): Promise<AudioDevices> {
    this.rate = rate
    this.aec = aec
    const [source, sink] = await Promise.all([
      this.resolve('sources', device),
      this.resolve('sinks', outputDevice || device)
    ])
    this.sink = sink
    // Only worth asking when there is an AEC to turn off.
    const systemEchoCancel = aec ? ((await this.detectEchoCancel({ source, sink })) ?? undefined) : undefined
    if (systemEchoCancel?.direction === 'mic') {
      aec?.close?.()
      this.aec = undefined
    }
    const devices: AudioDevices = systemEchoCancel ? { input: source, output: sink, systemEchoCancel } : { input: source, output: sink }
    // Stopped while looking up the devices: don't open a mic nobody will close.
    if (this.stopped) return devices
    this.pacer = new OutputPacer(
      { write: (frame, at) => this.writeOut(frame, at) },
      this.clock,
      { rate, frameMs: this.frameMs, writeAheadMs: this.writeAheadMs, tickMs: this.tickMs, latencyMs: this.playbackLatencyMs },
      (samples, total) => this.events.emit('played', samples, total)
    )
    this.micFrames = new Reframer(Math.round((rate * this.frameMs) / 1000) * 2, (frame) => this.onMicFrame(frame))
    this.startRecord(source)
    return devices
  }

  play(pcm: Buffer): void {
    if (this.stopped) return
    this.pacer?.push(pcm)
  }

  flush(): number {
    return this.pacer?.flush() ?? 0
  }

  playedSamples(): number {
    return this.pacer?.playedSamples() ?? 0
  }

  queuedSamples(): number {
    return this.pacer?.queuedSamples() ?? 0
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.pacer?.reset()
    this.micFrames?.reset()
    this.out?.kill('SIGKILL')
    this.out = null
    this.rec?.kill()
    this.rec = null
    this.aec?.close?.()
  }

  private args(direction: 'playback' | 'record', target: string | null, latencyMs: number): string[] {
    const args = [`--${direction}`, '--raw', '--rate', String(this.rate), '--channels', '1', '--format', 's16', '--latency', `${latencyMs}ms`]
    if (target) args.push('--target', target)
    return [...args, '-']
  }

  // The output process starts on the first frame, not at start(), so an idle session doesn't hold
  // the speaker open; after that it stays up across flushes, and is only replaced if it died.
  private ensureOut(): PwProc {
    if (this.out && this.out.exitCode === null) return this.out
    const p = this.spawnProc('playback', this.args('playback', this.sink, this.playbackLatencyMs))
    this.out = p
    const gone = () => {
      if (this.out !== p) return
      this.out = null
      // A dead player never drains; unblock so the next frame respawns it.
      this.pacer?.resume()
    }
    p.on('exit', gone)
    p.on('error', gone)
    p.stdin?.on('error', () => undefined)
    p.stdin?.on('drain', () => {
      if (this.out === p) this.pacer?.resume()
    })
    return p
  }

  private writeOut(frame: Buffer, at: number): boolean {
    if (this.stopped) return true
    // A player that won't stay up (pw-cat missing, device gone) would otherwise be respawned for
    // every 20 ms frame; drop audio for a second between attempts instead.
    const alive = this.out && this.out.exitCode === null
    if (!alive && this.clock.now() - this.lastSpawn < RESPAWN_MS) return true
    if (!alive) this.lastSpawn = this.clock.now()
    const p = this.ensureOut()
    this.aec?.render(frame, at)
    return p.stdin ? p.stdin.write(frame) : true
  }

  private startRecord(source: string | null): void {
    const p = this.spawnProc('record', this.args('record', source, this.recordLatencyMs))
    this.rec = p
    p.stdout?.on('data', (chunk: Buffer) => {
      if (!this.stopped) this.micFrames?.push(chunk)
    })
    p.on('exit', (code: number | null) => this.micEnded(`Microphone stopped (pw-cat exit ${code})`))
    p.on('error', (err: Error) => this.micEnded(`Microphone failed: ${err.message}`))
  }

  private onMicFrame(frame: Buffer): void {
    const out = this.aec ? this.aec.capture(frame, this.clock.now()) : frame
    this.events.emit('mic', out)
  }

  private micEnded(reason: string): void {
    if (this.stopped || this.ended) return
    this.ended = true
    this.events.emit('ended', reason)
  }
}
