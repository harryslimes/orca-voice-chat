// Audio I/O for a voice session. Duplex by contract, both directions in one object: echo
// cancellation needs what went to the speaker and what came from the mic on one timeline, and a
// backend that owned only one direction could never hand an AEC stage both.

export type AudioDevices = {
  input: string | null
  output: string | null
  // An echo canceller the system already has on the path (Linux: a PipeWire/PulseAudio
  // echo-cancel node). On the mic, the backend has dropped (and closed) the `aec` it was given,
  // so echo isn't cancelled twice; on the speaker only, the `aec` still runs.
  systemEchoCancel?: { node: string; direction: 'mic' | 'speaker' }
}

// The echo-cancellation seam. A backend calls `render` with every output frame, unchanged, the
// moment it hands that frame to the device, and passes every mic frame through `capture` before
// anyone else sees it. `at` is the backend clock (ms) at which the frame is due to start
// sounding, or was captured, so a canceller can line the two streams up.
//
// Render frames arrive *before* they are heard (by the write-ahead plus the device's latency),
// never after: an AEC can delay a reference it got early, but can't cancel echo whose reference
// it hasn't seen yet. Gaps between replies send nothing; `at` jumps forward across them, so a
// canceller that pairs the streams by sample count has to fill the gaps itself (aec3.ts does).
export interface EchoCanceller {
  render(frame: Buffer, at: number): void
  capture(frame: Buffer, at: number): Buffer
  close?(): void
}

export type AudioStartOptions = {
  rate: number
  // Part of the device name to match (both directions); empty for the system defaults.
  device: string
  // Part of the playback device's name, when it isn't the mic's (a room mic with the TV as the
  // speaker); empty or absent means `device`.
  outputDevice?: string
  aec?: EchoCanceller
}

export type AudioEvents = {
  // Mic audio, PCM16 mono at the start rate, in fixed-size frames (after `capture`, if an AEC is set).
  mic: (frame: Buffer) => void
  // Output samples now rendered, and the running total.
  played: (samples: number, total: number) => void
  // The mic is gone; the session can't carry on without it.
  ended: (reason: string) => void
}

export interface AudioBackend {
  start(opts: AudioStartOptions): Promise<AudioDevices>
  on<E extends keyof AudioEvents>(event: E, cb: AudioEvents[E]): () => void
  // Queue PCM16 mono for playback; returns at once.
  play(pcm: Buffer): void
  // Drop queued audio that hasn't been handed to the device; the output stream stays up. What
  // was already written (at most the write-ahead) still plays out. Returns the samples dropped.
  flush(): number
  playedSamples(): number
  queuedSamples(): number
  stop(): void
}

export interface Clock {
  now(): number
  every(ms: number, fn: () => void): () => void
}

export const realClock: Clock = {
  now: () => performance.now(),
  every: (ms, fn) => {
    const t = setInterval(fn, ms)
    return () => clearInterval(t)
  }
}

export class Emitter<T extends Record<string, (...args: any[]) => void>> {
  private listeners = new Map<keyof T, Set<(...args: any[]) => void>>()

  on<E extends keyof T>(event: E, cb: T[E]): () => void {
    let set = this.listeners.get(event)
    if (!set) this.listeners.set(event, (set = new Set()))
    set.add(cb)
    return () => set!.delete(cb)
  }

  emit<E extends keyof T>(event: E, ...args: Parameters<T[E]>): void {
    for (const cb of this.listeners.get(event) ?? []) cb(...args)
  }
}

// Cuts a byte stream into fixed-size frames. Pipes deliver whatever size they like, and an AEC
// wants every frame the same length.
export class Reframer {
  private pending: Buffer[] = []
  private pendingBytes = 0

  constructor(
    private readonly frameBytes: number,
    private readonly out: (frame: Buffer) => void
  ) {}

  push(chunk: Buffer): void {
    this.pending.push(chunk)
    this.pendingBytes += chunk.length
    if (this.pendingBytes < this.frameBytes) return
    let all = Buffer.concat(this.pending)
    while (all.length >= this.frameBytes) {
      this.out(all.subarray(0, this.frameBytes))
      all = all.subarray(this.frameBytes)
    }
    this.pending = all.length ? [all] : []
    this.pendingBytes = all.length
  }

  reset(): void {
    this.pending = []
    this.pendingBytes = 0
  }
}
