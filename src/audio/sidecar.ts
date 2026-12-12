// The worker's side of the audio sidecar (sidecar/, a small Rust binary on cpal): its wire format,
// its clock, and finding the binary for this OS. sidecar/src/proto.rs is the other half.
//
// Every message is one type byte, a u32 LE payload length, then the payload. Times are the
// sidecar's monotonic clock in microseconds.
//   worker -> sidecar  'P' PCM16 mono to play | 'F' flush the playback queue | 'Q' quit
//   sidecar -> worker  'H' JSON hello (devices opened) | 'M' i64 captured, i64 now, PCM16 frame
//                      'C' i64 now, i64 due, u64 first index, u32 count (samples handed to the device)
//                      'D' i64 now, u64 count (samples dropped: flush, or no speaker)
//                      'E' JSON {scope, message, fatal} | 'L' log line
import { chmod, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MAX_PAYLOAD = 16 << 20

export function encodeFrame(type: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const head = Buffer.alloc(5)
  head[0] = type.charCodeAt(0)
  head.writeUInt32LE(payload.length, 1)
  return Buffer.concat([head, payload])
}

export type SidecarDevice = { name: string; id: string; rate: number; channels: number; format: string; matched: boolean }
export type SidecarHello = { v: number; host: string; input: SidecarDevice | null; output: SidecarDevice | null }

export type SidecarMessage =
  | { type: 'hello'; hello: SidecarHello }
  | { type: 'mic'; capturedUs: number; nowUs: number; pcm: Buffer }
  | { type: 'consumed'; nowUs: number; dueUs: number; first: number; count: number }
  | { type: 'dropped'; nowUs: number; count: number }
  | { type: 'error'; scope: string; message: string; fatal: boolean }
  | { type: 'log'; line: string }

// i64/u64 to number: microsecond clocks and sample indices stay far inside 2^53.
const i64 = (b: Buffer, at: number) => Number(b.readBigInt64LE(at))
const u64 = (b: Buffer, at: number) => Number(b.readBigUInt64LE(at))

export function parseMessage(type: number, p: Buffer): SidecarMessage | null {
  switch (String.fromCharCode(type)) {
    case 'H':
      return { type: 'hello', hello: JSON.parse(p.toString('utf8')) as SidecarHello }
    case 'M':
      return p.length < 16 ? null : { type: 'mic', capturedUs: i64(p, 0), nowUs: i64(p, 8), pcm: p.subarray(16) }
    case 'C':
      return p.length < 28 ? null : { type: 'consumed', nowUs: i64(p, 0), dueUs: i64(p, 8), first: u64(p, 16), count: p.readUInt32LE(24) }
    case 'D':
      return p.length < 16 ? null : { type: 'dropped', nowUs: i64(p, 0), count: u64(p, 8) }
    case 'E': {
      const e = JSON.parse(p.toString('utf8')) as { scope?: string; message?: string; fatal?: boolean }
      return { type: 'error', scope: e.scope ?? 'unknown', message: e.message ?? '', fatal: !!e.fatal }
    }
    case 'L':
      return { type: 'log', line: p.toString('utf8') }
    default:
      return null
  }
}

// Reassembles messages from a pipe that delivers whatever chunk sizes it likes.
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0)

  constructor(
    private readonly out: (msg: SidecarMessage) => void,
    private readonly bad: (why: string) => void = () => undefined
  ) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    let at = 0
    while (this.buf.length - at >= 5) {
      const len = this.buf.readUInt32LE(at + 1)
      if (len > MAX_PAYLOAD) {
        // Out of step with the stream; nothing after this can be trusted.
        this.bad(`message of ${len} bytes`)
        this.buf = Buffer.alloc(0)
        return
      }
      if (this.buf.length - at < 5 + len) break
      const type = this.buf[at]
      const payload = this.buf.subarray(at + 5, at + 5 + len)
      at += 5 + len
      let msg: SidecarMessage | null = null
      try {
        msg = parseMessage(type, payload)
      } catch (err) {
        this.bad(`unreadable '${String.fromCharCode(type)}': ${err instanceof Error ? err.message : String(err)}`)
      }
      if (msg) this.out(msg)
    }
    // Copy the remainder so a long-lived partial message doesn't pin a large chunk.
    this.buf = at === 0 ? this.buf : Buffer.from(this.buf.subarray(at))
  }
}

// Maps sidecar time to the backend clock. Both are monotonic and tick at the same rate; the
// offset is the smallest (arrival - sent) seen, which is the pipe's latency at its quickest, so
// mapped times are never later than the truth by more than that.
export class ClockMap {
  private offset: number | null = null

  observe(sidecarUs: number, nowMs: number): void {
    const o = nowMs - sidecarUs / 1000
    if (this.offset === null || o < this.offset) this.offset = o
  }

  toLocal(sidecarUs: number): number {
    return sidecarUs / 1000 + (this.offset ?? 0)
  }
}

export function sidecarName(platform: string = process.platform): string {
  return platform === 'win32' ? 'orca-voice-audio.exe' : 'orca-voice-audio'
}

// bin/<platform>-<arch>/ beside src/, inside the plugin folder (so it is part of what Orca hashes
// and the user approves). ORCA_VOICE_AUDIO_SIDECAR points at another build, for development.
export function sidecarPath(
  platform: string = process.platform,
  arch: string = process.arch,
  env: Record<string, string | undefined> = process.env,
  moduleUrl: string = import.meta.url
): string {
  if (env.ORCA_VOICE_AUDIO_SIDECAR) return env.ORCA_VOICE_AUDIO_SIDECAR
  const url = new URL('../../', moduleUrl)
  if (url.protocol !== 'file:') throw new Error(`can't locate the plugin folder from ${moduleUrl}`)
  return join(fileURLToPath(url), 'bin', `${platform}-${arch}`, sidecarName(platform))
}

export type FsOps = {
  stat(path: string): Promise<{ mode: number; isFile(): boolean }>
  chmod(path: string, mode: number): Promise<void>
}

const realFs: FsOps = { stat, chmod }

// Orca's Git install writes a blob committed as 100755 with mode 0755, and copies keep modes,
// so the bit normally survives. A plugin folder copied some other way (an archive, a sync tool)
// can lose it; put it back rather than fail with a bare EACCES from spawn.
export async function ensureExecutable(path: string, platform: string = process.platform, fs: FsOps = realFs): Promise<void> {
  let st: { mode: number; isFile(): boolean }
  try {
    st = await fs.stat(path)
  } catch {
    throw new Error(`no audio helper for this system: ${path} is missing (native audio is built for linux-x64, linux-arm64, darwin-arm64, darwin-x64 and win32-x64)`)
  }
  if (!st.isFile()) throw new Error(`audio helper ${path} is not a file`)
  if (platform === 'win32' || (st.mode & 0o111) === 0o111) return
  try {
    await fs.chmod(path, st.mode | 0o755)
  } catch (err) {
    throw new Error(
      `audio helper ${path} isn't executable and it can't be made so (${err instanceof Error ? err.message : String(err)}); run: chmod +x '${path}'`
    )
  }
}
