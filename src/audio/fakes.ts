// Test doubles: a clock that only moves when told to, a pw-cat that records what it was fed, and
// a cpal sidecar that speaks its protocol.
import type { Clock } from './backend'
import type { SidecarProc, SidecarSpawn } from './cpal'
import type { PwProc, PwSpawn } from './pwcat'
import { encodeFrame, type SidecarDevice } from './sidecar'

export class FakeClock implements Clock {
  t = 0
  private timers: { id: number; ms: number; next: number; fn: () => void }[] = []
  private seq = 0

  now(): number {
    return this.t
  }

  every(ms: number, fn: () => void): () => void {
    const id = ++this.seq
    this.timers.push({ id, ms, next: this.t + ms, fn })
    return () => {
      this.timers = this.timers.filter((x) => x.id !== id)
    }
  }

  active(): number {
    return this.timers.length
  }

  advance(ms: number): void {
    const until = this.t + ms
    for (;;) {
      const due = this.timers.filter((x) => x.next <= until).sort((a, b) => a.next - b.next)[0]
      if (!due) break
      this.t = due.next
      due.next += due.ms
      due.fn()
    }
    this.t = until
  }
}

type Handler = (...a: any[]) => void

export class FakeProc implements PwProc {
  exitCode: number | null = null
  killed: string[] = []
  written: Buffer[] = []
  full = false
  private handlers = new Map<string, Handler[]>()
  private stdinHandlers = new Map<string, Handler[]>()
  private stdoutHandlers: Handler[] = []

  constructor(readonly direction: 'playback' | 'record', readonly args: string[]) {}

  stdin = {
    write: (b: Buffer): boolean => {
      this.written.push(Buffer.from(b))
      return !this.full
    },
    on: (event: string, cb: Handler) => {
      this.stdinHandlers.set(event, [...(this.stdinHandlers.get(event) ?? []), cb])
    }
  }

  stdout = {
    on: (_event: 'data', cb: Handler) => {
      this.stdoutHandlers.push(cb)
    }
  }

  on(event: string, cb: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb])
  }

  kill(signal = 'SIGTERM'): void {
    this.killed.push(signal)
  }

  bytes(): number {
    return this.written.reduce((n, b) => n + b.length, 0)
  }

  drain(): void {
    this.full = false
    for (const cb of this.stdinHandlers.get('drain') ?? []) cb()
  }

  data(chunk: Buffer): void {
    for (const cb of this.stdoutHandlers) cb(chunk)
  }

  exit(code: number | null): void {
    this.exitCode = code
    for (const cb of this.handlers.get('exit') ?? []) cb(code)
  }
}

export function fakeSpawn(): { spawn: PwSpawn; procs: FakeProc[] } {
  const procs: FakeProc[] = []
  return {
    procs,
    spawn: (direction, args) => {
      const p = new FakeProc(direction, args)
      procs.push(p)
      return p
    }
  }
}

// A stand-in for the cpal sidecar: decodes what the backend writes, and speaks the sidecar's
// side of the protocol on demand.
export class FakeSidecar implements SidecarProc {
  exitCode: number | null = null
  killed: string[] = []
  ended = false
  full = false
  // Every message the backend sent, decoded.
  sent: { type: string; payload: Buffer }[] = []
  private pending: Buffer = Buffer.alloc(0)
  private handlers = new Map<string, Handler[]>()
  private stdinHandlers = new Map<string, Handler[]>()
  private stdoutHandlers: Handler[] = []

  constructor(readonly file: string, readonly args: string[]) {}

  stdin = {
    write: (b: Buffer): boolean => {
      this.pending = Buffer.concat([this.pending, b])
      while (this.pending.length >= 5) {
        const len = this.pending.readUInt32LE(1)
        if (this.pending.length < 5 + len) break
        this.sent.push({ type: String.fromCharCode(this.pending[0]), payload: Buffer.from(this.pending.subarray(5, 5 + len)) })
        this.pending = this.pending.subarray(5 + len)
      }
      return !this.full
    },
    end: () => {
      this.ended = true
    },
    on: (event: string, cb: Handler) => {
      this.stdinHandlers.set(event, [...(this.stdinHandlers.get(event) ?? []), cb])
    }
  }

  stdout = {
    on: (_event: 'data', cb: Handler) => {
      this.stdoutHandlers.push(cb)
    }
  }

  on(event: string, cb: Handler): void {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb])
  }

  kill(signal = 'SIGTERM'): void {
    this.killed.push(signal)
  }

  // PCM the backend has sent for playback, in order.
  played(): Buffer {
    return Buffer.concat(this.sent.filter((m) => m.type === 'P').map((m) => m.payload))
  }

  playedSamples(): number {
    return this.played().length >> 1
  }

  drain(): void {
    this.full = false
    for (const cb of this.stdinHandlers.get('drain') ?? []) cb()
  }

  // Raw bytes on stdout, as the pipe might split them.
  data(chunk: Buffer): void {
    for (const cb of this.stdoutHandlers) cb(chunk)
  }

  emit(type: string, payload: Buffer): void {
    this.data(encodeFrame(type, payload))
  }

  hello(over: { input?: Partial<SidecarDevice> | null; output?: Partial<SidecarDevice> | null } = {}): void {
    const dev = (name: string): SidecarDevice => ({ name, id: name, rate: 48000, channels: 2, format: 'F32', matched: true })
    const h = {
      v: 1,
      host: 'Fake',
      input: over.input === null ? null : { ...dev('Fake Mic'), ...over.input },
      output: over.output === null ? null : { ...dev('Fake Speaker'), ...over.output }
    }
    this.emit('H', Buffer.from(JSON.stringify(h)))
  }

  mic(capturedUs: number, nowUs: number, pcm: Buffer): void {
    const head = Buffer.alloc(16)
    head.writeBigInt64LE(BigInt(capturedUs), 0)
    head.writeBigInt64LE(BigInt(nowUs), 8)
    this.emit('M', Buffer.concat([head, pcm]))
  }

  consumed(nowUs: number, dueUs: number, first: number, count: number): void {
    const p = Buffer.alloc(28)
    p.writeBigInt64LE(BigInt(nowUs), 0)
    p.writeBigInt64LE(BigInt(dueUs), 8)
    p.writeBigUInt64LE(BigInt(first), 16)
    p.writeUInt32LE(count, 24)
    this.emit('C', p)
  }

  dropped(nowUs: number, count: number): void {
    const p = Buffer.alloc(16)
    p.writeBigInt64LE(BigInt(nowUs), 0)
    p.writeBigUInt64LE(BigInt(count), 8)
    this.emit('D', p)
  }

  error(scope: string, message: string, fatal: boolean): void {
    this.emit('E', Buffer.from(JSON.stringify({ scope, message, fatal })))
  }

  exit(code: number | null): void {
    this.exitCode = code
    for (const cb of this.handlers.get('exit') ?? []) cb(code)
  }
}

export function fakeSidecarSpawn(): { spawn: SidecarSpawn; procs: FakeSidecar[] } {
  const procs: FakeSidecar[] = []
  return {
    procs,
    spawn: (file, args) => {
      const p = new FakeSidecar(file, args)
      procs.push(p)
      return p
    }
  }
}
