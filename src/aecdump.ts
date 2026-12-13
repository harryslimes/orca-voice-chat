// Records what the echo canceller sees, for studying it offline: while the flag file
// ~/.cache/orca-voice-chat/aec-dump exists, each voice session writes three 16 kHz mono WAVs
// (the mic, the reference placed beside it, the cleaned mic) to ~/.cache/orca-voice-chat/aec-dumps/
// <session start>/. The three are sample-aligned, so a cross-correlation of mic against reference
// gives the echo delay AEC3 has to find. Capped at ten minutes; checked each diag tick, so it can
// be switched on and off mid-session.
import { closeSync, existsSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const DUMP_ROOT = join(homedir(), '.cache', 'orca-voice-chat')
export const DUMP_FLAG = join(DUMP_ROOT, 'aec-dump')
const RATE = 16000
const MAX_SAMPLES = RATE * 600

export function dumpWanted(flag = DUMP_FLAG): boolean {
  return existsSync(flag)
}

function header(samples: number): Buffer {
  const h = Buffer.alloc(44)
  const bytes = samples * 2
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + bytes, 4)
  h.write('WAVE', 8)
  h.write('fmt ', 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(RATE, 24)
  h.writeUInt32LE(RATE * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(bytes, 40)
  return h
}

function pcm(x: Float32Array): Buffer {
  const b = Buffer.alloc(x.length * 2)
  for (let i = 0; i < x.length; i++) {
    const v = Math.round(x[i] * 32768)
    b.writeInt16LE(v > 32767 ? 32767 : v < -32768 ? -32768 : v, i * 2)
  }
  return b
}

export class AecDump {
  readonly dir: string
  private fds: number[]
  private samples = 0
  private closed = false

  constructor(root = join(DUMP_ROOT, 'aec-dumps'), now = new Date()) {
    this.dir = join(root, now.toISOString().replace(/[:.]/g, '-'))
    mkdirSync(this.dir, { recursive: true })
    this.fds = ['mic', 'ref', 'clean'].map((n) => {
      const fd = openSync(join(this.dir, `${n}.wav`), 'w')
      writeSync(fd, header(0))
      return fd
    })
  }

  // One block as AEC3 saw it. Returns false once full (or closed).
  write(mic: Float32Array, ref: Float32Array, clean: Float32Array): boolean {
    if (this.closed) return false
    const n = Math.min(mic.length, ref.length, clean.length)
    ;[mic, ref, clean].forEach((x, i) => writeSync(this.fds[i], pcm(x.subarray(0, n))))
    this.samples += n
    if (this.samples >= MAX_SAMPLES) this.close()
    return !this.closed
  }

  // Fixes the WAV headers to the length written.
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const fd of this.fds) {
      writeSync(fd, header(this.samples), 0, 44, 0)
      closeSync(fd)
    }
  }
}
