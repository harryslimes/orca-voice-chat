// Speaker verification ("Only respond to my voice"): the server keeps a voice profile for the
// person, the plugin records and uploads clips, and the realtime session filters other voices.
// This file is the plugin's side of the server's /v1/speaker and /v1/capabilities API, kept free
// of Orca so it can be tested against a fake server.
import type { SpeakerCaps, SpeakerQuality, SpeakerVerifyResult, SpeakerEnrolResult } from './protocol'

// How long the panel asks the person to record, and the clip used to test the profile.
export const ENROL_SECONDS = 30
export const TEST_SECONDS = 3
// Read aloud while enrolling: varied sounds, a few numbers. Enough for about 30 s at a normal pace.
export const ENROL_SENTENCES = [
  'The quick brown fox jumps over the lazy dog, and then it sleeps for a while.',
  'Please open the window a little, because the kitchen is getting warm.',
  'I usually check my messages in the morning, before the first meeting starts.',
  'Tomorrow we will look at the results together and decide what to change next.',
  'Numbers like twelve, forty-five and two thousand are easy to read out loud.'
]
// The server's own minimum when it doesn't say.
export const DEFAULT_MIN_ENROL_SECONDS = 20

export const NO_SPEAKER_CAPS: SpeakerCaps = { available: false, minEnrolSeconds: DEFAULT_MIN_ENROL_SECONDS }

// The HTTP URL of a path on the voice server, from its realtime (ws/wss) URL: same host and port.
export function speakerUrl(realtime: string, path: string): string {
  const u = new URL(realtime)
  u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'
  u.pathname = path
  u.search = ''
  u.hash = ''
  return u.toString()
}

// GET /v1/capabilities. Anything but a clear `available: true` hides the feature.
export function parseCapabilities(status: number, body: unknown): SpeakerCaps {
  if (status < 200 || status >= 300) return NO_SPEAKER_CAPS
  const sv = (body as { speaker_verification?: { available?: unknown; min_enroll_seconds?: unknown } } | null)?.speaker_verification
  if (!sv || sv.available !== true) return NO_SPEAKER_CAPS
  const min = typeof sv.min_enroll_seconds === 'number' && sv.min_enroll_seconds > 0 ? sv.min_enroll_seconds : DEFAULT_MIN_ENROL_SECONDS
  return { available: true, minEnrolSeconds: min }
}

// The realtime message that turns the filter on (enabled) or off for a profile.
export function speakerFilterUpdate(profileId: string, enabled: boolean): Record<string, unknown> {
  return { type: 'session.update', session: { speaker_filter: { profile_id: profileId, enabled } } }
}

// Resamples mono PCM16 (little-endian) by averaging the input samples each output sample covers,
// which also keeps the high frequencies from folding back into the speech band. Mic audio arrives
// at the session rate (24 kHz); the server's profiles are 16 kHz.
export function resamplePcm16(pcm: Buffer, from: number, to: number): Buffer {
  const n = Math.floor(pcm.length / 2)
  if (from === to) return Buffer.from(pcm.subarray(0, n * 2))
  const ratio = from / to
  const outN = Math.floor(n / ratio)
  const out = Buffer.alloc(outN * 2)
  for (let j = 0; j < outN; j++) {
    const start = j * ratio
    const end = start + ratio
    let sum = 0
    for (let i = Math.floor(start); i < end && i < n; i++) {
      const overlap = Math.min(i + 1, end) - Math.max(i, start)
      if (overlap > 0) sum += pcm.readInt16LE(i * 2) * overlap
    }
    const v = Math.round(sum / ratio)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), j * 2)
  }
  return out
}

// Reads the enrolment answer, refusing anything that isn't the contract's shape.
export function parseEnrol(body: unknown): SpeakerEnrolResult {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.profile_id !== 'string' || !b.profile_id) throw new Error('The server answered without a profile id')
  const quality = (typeof b.quality === 'string' ? b.quality : 'noisy') as SpeakerQuality
  return {
    profileId: b.profile_id,
    seconds: typeof b.seconds === 'number' ? b.seconds : 0,
    quality,
    message: typeof b.message === 'string' ? b.message : ''
  }
}

export function parseVerify(body: unknown): SpeakerVerifyResult {
  const b = (body ?? {}) as Record<string, unknown>
  if (typeof b.match !== 'boolean' || typeof b.score !== 'number') throw new Error('The server answered without a verdict')
  return {
    match: b.match,
    score: b.score,
    threshold: typeof b.threshold === 'number' ? b.threshold : null
  }
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

// The server's speaker API. `fetcher` is injectable so tests can stand in for the server.
export class SpeakerApi {
  constructor(
    private readonly realtime: string,
    private readonly fetcher: FetchLike = (url, init) => fetch(url, init)
  ) {}

  private url(path: string): string {
    return speakerUrl(this.realtime, path)
  }

  async capabilities(): Promise<SpeakerCaps> {
    const res = await this.fetcher(this.url('/v1/capabilities'), { signal: AbortSignal.timeout(8000) })
    return parseCapabilities(res.status, res.ok ? await res.json().catch(() => null) : null)
  }

  // A new profile from one or more WAV clips (16 kHz mono PCM16).
  async createProfile(clips: Buffer[]): Promise<SpeakerEnrolResult> {
    const form = new FormData()
    clips.forEach((clip, i) => form.append('clip', new Blob([new Uint8Array(clip)], { type: 'audio/wav' }), `clip-${i + 1}.wav`))
    const res = await this.fetcher(this.url('/v1/speaker/profiles'), { method: 'POST', body: form, signal: AbortSignal.timeout(60000) })
    if (!res.ok) throw new Error(`The server answered HTTP ${res.status} to the recording`)
    return parseEnrol(await res.json().catch(() => null))
  }

  // Whether the server still has the profile. Only a 404 says it is gone; other failures are
  // taken as "still there", so an unreachable server doesn't make the profile look lost.
  async hasProfile(profileId: string): Promise<boolean> {
    const res = await this.fetcher(this.url(`/v1/speaker/profiles/${encodeURIComponent(profileId)}`), {
      signal: AbortSignal.timeout(8000)
    })
    return res.status !== 404
  }

  async deleteProfile(profileId: string): Promise<void> {
    const res = await this.fetcher(this.url(`/v1/speaker/profiles/${encodeURIComponent(profileId)}`), {
      method: 'DELETE',
      signal: AbortSignal.timeout(8000)
    })
    if (!res.ok && res.status !== 404) throw new Error(`The server answered HTTP ${res.status} to the delete`)
  }

  // Does one clip match the profile.
  async verify(profileId: string, clip: Buffer): Promise<SpeakerVerifyResult> {
    const form = new FormData()
    form.append('profile_id', profileId)
    form.append('clip', new Blob([new Uint8Array(clip)], { type: 'audio/wav' }), 'test.wav')
    const res = await this.fetcher(this.url('/v1/speaker/verify'), { method: 'POST', body: form, signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error(`The server answered HTTP ${res.status} to the test`)
    return parseVerify(await res.json().catch(() => null))
  }
}

// What the enrolment answer means for the person, in words for the panel.
export function qualityLine(quality: SpeakerQuality): string {
  if (quality === 'good') return 'Saved. Your voice is recognised.'
  if (quality === 'too_short') return 'Too short. Read for longer, at least the minimum shown.'
  if (quality === 'noisy') return 'Too noisy. Try again somewhere quieter.'
  return 'Not saved. Try again.'
}
