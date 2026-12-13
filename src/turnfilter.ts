// Decides whether a finished transcript becomes a chat turn. Two kinds of junk get through the
// server: very short bursts (a cough, a click, the reply's own voice) that the speech-to-text model
// turns into a plausible single word ("answer.", "Okay.", "Boo."), and a transcript the chat
// already has, sent again because the server re-transcribed the turn.

// A transcript this short is a candidate phantom: at most this many words...
export const PHANTOM_MAX_WORDS = 2
// ...or fewer than this many characters (letters, digits and spaces, after normalising).
export const PHANTOM_MAX_CHARS = 12
// A short transcript is only suspect if its speech lasted less than this.
export const PHANTOM_MAX_SPEECH_MS = 1500
// While our own playback is going, speech must last at least this long to count at all.
export const PLAYING_MIN_SPEECH_MS = 500
// The loudest 100 ms of the turn's mic audio must reach this (dBFS) for a short burst to count as
// clear speech. Headset speech is usually -30 to -15 dBFS there; breath and clicks well below.
export const CLEAR_SPEECH_DBFS = -38
// The same text again within this long is a repeat, not a new turn.
export const REPEAT_WINDOW_MS = 30_000

export type FilterSettings = {
  maxWords: number
  maxChars: number
  maxSpeechMs: number
  playingMinSpeechMs: number
  clearSpeechDbfs: number
  repeatWindowMs: number
}

export const DEFAULT_FILTER: FilterSettings = {
  maxWords: PHANTOM_MAX_WORDS,
  maxChars: PHANTOM_MAX_CHARS,
  maxSpeechMs: PHANTOM_MAX_SPEECH_MS,
  playingMinSpeechMs: PLAYING_MIN_SPEECH_MS,
  clearSpeechDbfs: CLEAR_SPEECH_DBFS,
  repeatWindowMs: REPEAT_WINDOW_MS
}

// What we know about the speech that produced a transcript. Unknowns are null: a rule that needs
// one does not fire without it.
export type Segment = {
  speechMs: number | null
  playing: boolean
  peakDbfs: number | null
  // Push to talk: the user pressed a key to speak, so a short turn is meant.
  deliberate?: boolean
}

export type Prior = { norm: string; at: number; itemId: string }

export type Verdict =
  | { keep: true; text: string; continues: string | null }
  | { keep: false; reason: string }

export function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/'/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function fmt(n: number | null, unit: string): string {
  return n === null ? `?${unit}` : `${Math.round(n)}${unit}`
}

// The short-burst rule alone: null to keep, else the reason to drop.
export function phantomReason(text: string, seg: Segment, s: FilterSettings = DEFAULT_FILTER): string | null {
  if (seg.deliberate || seg.speechMs === null) return null
  const norm = normalise(text)
  const words = norm ? norm.split(' ').length : 0
  if (words > s.maxWords && norm.length >= s.maxChars) return null
  if (seg.speechMs >= s.maxSpeechMs) return null
  const clear = seg.peakDbfs !== null && seg.peakDbfs >= s.clearSpeechDbfs
  const detail = `${words} word${words === 1 ? '' : 's'}, speech ${fmt(seg.speechMs, 'ms')}, peak ${fmt(seg.peakDbfs, 'dBFS')}${seg.playing ? ', while playing' : ''}`
  if (seg.playing) {
    if (seg.speechMs < s.playingMinSpeechMs) return `short burst while playing (${detail})`
    if (!clear) return `short and quiet while playing (${detail})`
    return null
  }
  if (!clear) return `short and quiet (${detail})`
  return null
}

// The whole decision. `prior` is the last transcript that went to the chat; a transcript that
// repeats it is dropped, and one that repeats it and goes on is a re-transcribed continuation, so
// only the words past it are kept (the server's external.turn.cancelled should have said so).
export function judgeTurn(
  text: string,
  seg: Segment,
  prior: Prior | null,
  now: number,
  s: FilterSettings = DEFAULT_FILTER
): Verdict {
  const trimmed = text.trim()
  const norm = normalise(trimmed)
  if (!norm) return { keep: false, reason: 'no words' }
  if (prior && now - prior.at <= s.repeatWindowMs && prior.norm) {
    const ago = `${((now - prior.at) / 1000).toFixed(1)} s`
    if (norm === prior.norm) return { keep: false, reason: `repeat of the turn sent ${ago} ago` }
    if (norm.startsWith(prior.norm + ' ')) {
      const tail = afterWords(trimmed, prior.norm.split(' ').length)
      if (!tail) return { keep: false, reason: `repeat of the turn sent ${ago} ago` }
      const why = phantomReason(tail, seg, s)
      if (why) return { keep: false, reason: `repeat of the turn sent ${ago} ago, and the rest is ${why}` }
      return { keep: true, text: tail, continues: prior.itemId }
    }
  }
  const why = phantomReason(trimmed, seg, s)
  if (why) return { keep: false, reason: why }
  return { keep: true, text: trimmed, continues: null }
}

// The original text past its first `n` normalised words, punctuation kept.
function afterWords(text: string, n: number): string {
  let seen = 0
  const tokens = text.split(/\s+/).filter(Boolean)
  for (let i = 0; i < tokens.length; i++) {
    if (seen >= n) return tokens.slice(i).join(' ')
    seen += normalise(tokens[i]).split(' ').filter(Boolean).length
  }
  return ''
}

// Loudest 100 ms of 16-bit mono PCM, in dBFS (null if there is less than that).
export function peakDbfs(pcm: Buffer, rate: number): number | null {
  const win = Math.floor(rate / 10)
  const samples = Math.floor(pcm.length / 2)
  if (samples < win) return null
  let best = 0
  for (let start = 0; start + win <= samples; start += Math.floor(win / 2)) {
    let sum = 0
    for (let i = start; i < start + win; i++) {
      const v = pcm.readInt16LE(i * 2) / 32768
      sum += v * v
    }
    best = Math.max(best, sum / win)
  }
  return best > 0 ? 10 * Math.log10(best) : -120
}

// Speech time for one turn, from the server's VAD events: the sum of each start..stop span (a
// turn can pause and resume). The events' audio_start_ms/audio_end_ms are used when the server
// sends them, else the time the events arrived.
export class SpeechClock {
  private spanStart: number | null = null
  private total = 0
  private any = false
  private playing = false
  // Whether the open span was timed by the server's audio clock rather than arrival time.
  private audioClock = false

  constructor(private readonly now: () => number = Date.now) {}

  started(ev: { audio_start_ms?: unknown }, playing: boolean): void {
    this.spanStart = typeof ev.audio_start_ms === 'number' ? ev.audio_start_ms : this.now()
    this.audioClock = typeof ev.audio_start_ms === 'number'
    this.any = true
    if (playing) this.playing = true
  }

  stopped(ev: { audio_end_ms?: unknown }, playing: boolean): void {
    if (this.spanStart === null) return
    const end = this.audioClock && typeof ev.audio_end_ms === 'number' ? ev.audio_end_ms : this.audioClock ? null : this.now()
    if (end !== null) this.total += Math.max(0, end - this.spanStart)
    else this.any = false // mixed clocks: don't guess
    this.spanStart = null
    if (playing) this.playing = true
  }

  // The turn is over (transcribed or dropped): what it measured, then start afresh.
  take(): { speechMs: number | null; playing: boolean } {
    let speechMs: number | null = this.any ? this.total : null
    // A transcript before any stop (push to talk, or a stop we missed): count up to now.
    if (this.spanStart !== null && !this.audioClock) speechMs = this.total + Math.max(0, this.now() - this.spanStart)
    else if (this.spanStart !== null) speechMs = null
    const out = { speechMs, playing: this.playing }
    this.spanStart = null
    this.total = 0
    this.any = false
    this.playing = false
    return out
  }
}
