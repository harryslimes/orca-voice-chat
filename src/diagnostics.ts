// Counts for judging echo cancellation live: how often the server thought the user started
// talking, how many of those became turns, and how many it threw away, split by whether our own
// playback was going at the time. Echo shows up as starts and failed turns during playback.
import type { Aec3Stats } from './audio'

// Server events trail the audio that caused them (the VAD's hangover plus the round trip), so an
// echo of a reply's last word is reported just after that word finished playing. Count anything
// within this of the last played sample as "during playback".
export const PLAYING_WINDOW_MS = 500

type Count = { all: number; playing: number }

// Below this over a few seconds of playback, echo is getting through: flagged in the line.
export const LOW_REDUCTION_DB = 10

// The echo reduction measured over this report's playback: "cut=27.3dB/12s", "LOW" when poor.
function measured(aec: Aec3Stats): string {
  const secs = aec.measuredSeconds ?? 0
  if (secs < 1 || aec.measuredDb == null) return ''
  const low = secs >= 3 && aec.measuredDb < LOW_REDUCTION_DB ? ' LOW' : ''
  return ` cut=${aec.measuredDb.toFixed(1)}dB/${Math.round(secs)}s${low}`
}

export class TurnDiagnostics {
  readonly speechStarted: Count = { all: 0, playing: 0 }
  readonly committed: Count = { all: 0, playing: 0 }
  readonly failed = new Map<string, Count>()
  private lastPlayedAt = -Infinity

  constructor(private readonly now: () => number = Date.now) {}

  // Call whenever playback advances (the backend's `played` event).
  played(): void {
    this.lastPlayedAt = this.now()
  }

  playing(): boolean {
    return this.now() - this.lastPlayedAt <= PLAYING_WINDOW_MS
  }

  event(ev: { type?: unknown; error?: { code?: unknown } }): void {
    const bump = (c: Count) => {
      c.all++
      if (this.playing()) c.playing++
    }
    if (ev.type === 'input_audio_buffer.speech_started') bump(this.speechStarted)
    else if (ev.type === 'input_audio_buffer.committed') bump(this.committed)
    else if (ev.type === 'conversation.item.input_audio_transcription.failed') {
      const code = String(ev.error?.code ?? 'unknown')
      let c = this.failed.get(code)
      if (!c) this.failed.set(code, (c = { all: 0, playing: 0 }))
      bump(c)
    }
  }

  line(aec: Aec3Stats | null): string {
    const n = (c: Count) => `${c.all} (${c.playing} playing)`
    const failed = [...this.failed].map(([code, c]) => `${code}=${n(c)}`).join(' ') || '0'
    const a = aec
      ? `aec delay=${aec.delayMs ?? '?'}ms erle=${aec.erleDb === null ? '?' : aec.erleDb.toFixed(1)}dB frames=${aec.frames}` +
        measured(aec) +
        (aec.referenceShort || aec.overflowSamples || aec.reanchors || aec.errors
          ? ` refShort=${aec.referenceShort} overflow=${aec.overflowSamples} reanchors=${aec.reanchors} errors=${aec.errors}`
          : '')
      : 'aec off'
    return `diag: ${a} | speech_started=${n(this.speechStarted)} committed=${n(this.committed)} failed: ${failed}`
  }
}
