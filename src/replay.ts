// The last reply's speech, kept so it can be played again. The server streams each reply's audio
// once and keeps none of it; the plugin holds the most recent one (cut off or not), as received.

// Ten minutes of 24 kHz PCM16 mono: anything longer keeps only its start.
export const MAX_REPLAY_BYTES = 24000 * 2 * 600

export class ReplyRecorder {
  private parts: Buffer[] = []
  private bytes = 0
  private last: Buffer | null = null

  constructor(private readonly max = MAX_REPLAY_BYTES) {}

  // A chunk of the reply being spoken now.
  add(chunk: Buffer): void {
    if (this.bytes >= this.max) return
    const keep = chunk.subarray(0, this.max - this.bytes)
    this.parts.push(keep)
    this.bytes += keep.length
  }

  // The reply's audio has all come (or it was cut off): it becomes the one to replay. A response
  // with no audio leaves the previous reply in place.
  done(): void {
    if (this.bytes > 0) this.last = Buffer.concat(this.parts, this.bytes)
    this.parts = []
    this.bytes = 0
  }

  // The reply's audio is unwanted (dropped as a stray from a chat focus has left).
  discard(): void {
    this.parts = []
    this.bytes = 0
  }

  latest(): Buffer | null {
    return this.last
  }
}
