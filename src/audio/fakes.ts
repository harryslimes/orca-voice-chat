// Test doubles: a clock that only moves when told to, and a pw-cat that records what it was fed.
import type { Clock } from './backend'
import type { PwProc, PwSpawn } from './pwcat'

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
