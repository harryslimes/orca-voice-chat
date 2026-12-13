import { assert, test } from 'orca/testing'
import {
  DEFAULT_MIN_ENROL_SECONDS,
  ENROL_SENTENCES,
  SpeakerApi,
  parseCapabilities,
  parseEnrol,
  parseVerify,
  qualityLine,
  resamplePcm16,
  speakerFilterUpdate,
  speakerUrl,
  type FetchLike
} from './speaker'
import { wav } from './worker'

type Seen = { method: string; url: string; body: FormData | null }

// A stand-in for the voice server: each route answers with a JSON body and status, and every request
// is recorded so a test can check what the plugin sent.
function fakeServer(routes: Record<string, (seen: Seen) => { status?: number; json?: unknown }>) {
  const seen: Seen[] = []
  const fetcher: FetchLike = async (url, init) => {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const record: Seen = { method, url, body: init?.body instanceof FormData ? init.body : null }
    seen.push(record)
    const route = routes[`${method} ${u.pathname}`]
    if (!route) return new Response('not found', { status: 404 })
    const out = route(record)
    return new Response(out.json === undefined ? null : JSON.stringify(out.json), {
      status: out.status ?? 200,
      headers: { 'content-type': 'application/json' }
    })
  }
  return { fetcher, seen }
}

const REALTIME = 'wss://gx10-224c.taild40423.ts.net:8770/v1/realtime'

test('the HTTP base is the realtime URL with http(s) and the same host and port', () => {
  assert.equal(speakerUrl(REALTIME, '/v1/capabilities'), 'https://gx10-224c.taild40423.ts.net:8770/v1/capabilities')
  assert.equal(speakerUrl('ws://192.168.1.5:8771/v1/realtime?agent=external', '/v1/speaker/verify'), 'http://192.168.1.5:8771/v1/speaker/verify')
})

test('capabilities: only a clear available:true shows the feature, with the server minimum', () => {
  assert.deepEqual(parseCapabilities(200, { speaker_verification: { available: true, min_enroll_seconds: 25 } }), {
    available: true,
    minEnrolSeconds: 25
  })
  assert.deepEqual(parseCapabilities(200, { speaker_verification: { available: true } }), {
    available: true,
    minEnrolSeconds: DEFAULT_MIN_ENROL_SECONDS
  })
  assert.equal(parseCapabilities(200, { speaker_verification: { available: false } }).available, false)
  assert.equal(parseCapabilities(200, { speaker_verification: { available: 'yes' } }).available, false)
  assert.equal(parseCapabilities(200, {}).available, false)
  assert.equal(parseCapabilities(404, null).available, false)
})

test('the filter message carries the profile and the on/off state', () => {
  assert.deepEqual(speakerFilterUpdate('prof-1', true), {
    type: 'session.update',
    session: { speaker_filter: { profile_id: 'prof-1', enabled: true } }
  })
  assert.deepEqual(speakerFilterUpdate('prof-1', false), {
    type: 'session.update',
    session: { speaker_filter: { profile_id: 'prof-1', enabled: false } }
  })
})

test('resampling 24 kHz to 16 kHz gives two thirds of the samples, and keeps a steady level', () => {
  const n = 24000
  const pcm = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) pcm.writeInt16LE(1000, i * 2)
  const out = resamplePcm16(pcm, 24000, 16000)
  assert.equal(out.length, 16000 * 2)
  for (let i = 0; i < 16000; i++) assert.equal(out.readInt16LE(i * 2), 1000)
})

test('resampling to the same rate copies, and loud samples are clamped', () => {
  const pcm = Buffer.alloc(4)
  pcm.writeInt16LE(32767, 0)
  pcm.writeInt16LE(-32768, 2)
  assert.deepEqual([...resamplePcm16(pcm, 16000, 16000)], [...pcm])
  const hot = Buffer.alloc(2 * 3)
  hot.writeInt16LE(32767, 0)
  hot.writeInt16LE(32767, 2)
  hot.writeInt16LE(32767, 4)
  assert.equal(resamplePcm16(hot, 24000, 16000).readInt16LE(0), 32767)
})

test('a 16 kHz clip is a WAV that says so', () => {
  const pcm = Buffer.alloc(320)
  const w = wav(pcm, 16000)
  assert.equal(w.toString('ascii', 0, 4), 'RIFF')
  assert.equal(w.readUInt32LE(24), 16000)
  assert.equal(w.readUInt32LE(28), 32000)
  assert.equal(w.length, 44 + 320)
})

test('the plugin asks for capabilities at the server URL it is connected to', async () => {
  const { fetcher, seen } = fakeServer({
    'GET /v1/capabilities': () => ({ json: { speaker_verification: { available: true, min_enroll_seconds: 20 } } })
  })
  const caps = await new SpeakerApi(REALTIME, fetcher).capabilities()
  assert.deepEqual(caps, { available: true, minEnrolSeconds: 20 })
  assert.equal(seen[0].url, 'https://gx10-224c.taild40423.ts.net:8770/v1/capabilities')
})

test('enrolment uploads the clip as multipart and reads the profile, quality and message back', async () => {
  const { fetcher, seen } = fakeServer({
    'POST /v1/speaker/profiles': () => ({ json: { profile_id: 'p-9', seconds: 29.5, quality: 'good', message: 'Looks clear.' } })
  })
  const clip = wav(Buffer.alloc(3200), 16000)
  const made = await new SpeakerApi(REALTIME, fetcher).createProfile([clip])
  assert.deepEqual(made, { profileId: 'p-9', seconds: 29.5, quality: 'good', message: 'Looks clear.' })
  const body = seen[0].body!
  const part = body.get('clip') as Blob
  assert.ok(part instanceof Blob, 'the clip is a file part named clip')
  assert.equal(part.size, clip.length)
})

test('a too-short or noisy clip comes back with its quality, for the panel to say so', async () => {
  const { fetcher } = fakeServer({
    'POST /v1/speaker/profiles': () => ({ json: { profile_id: 'p-1', seconds: 4, quality: 'too_short', message: 'Need 20 s.' } })
  })
  const made = await new SpeakerApi(REALTIME, fetcher).createProfile([wav(Buffer.alloc(64), 16000)])
  assert.equal(made.quality, 'too_short')
  assert.equal(made.seconds, 4)
})

test('an enrolment that fails, or has no profile id, is an error rather than a silent save', async () => {
  const failing = fakeServer({ 'POST /v1/speaker/profiles': () => ({ status: 500, json: { error: 'boom' } }) })
  let threw = ''
  try {
    await new SpeakerApi(REALTIME, failing.fetcher).createProfile([wav(Buffer.alloc(64), 16000)])
  } catch (err) {
    threw = (err as Error).message
  }
  assert.ok(threw.includes('HTTP 500'), threw)
  assert.throws(() => parseEnrol({ quality: 'good' }), /profile id/)
})

test('a test sends the profile id and one clip, and reads the verdict', async () => {
  const { fetcher, seen } = fakeServer({
    'POST /v1/speaker/verify': () => ({ json: { match: true, score: 0.83, threshold: 0.7 } })
  })
  const r = await new SpeakerApi(REALTIME, fetcher).verify('p-9', wav(Buffer.alloc(96), 16000))
  assert.deepEqual(r, { match: true, score: 0.83, threshold: 0.7 })
  assert.equal(seen[0].body!.get('profile_id'), 'p-9')
  assert.ok(seen[0].body!.get('clip') instanceof Blob)
})

test('a verdict with no threshold says so (null), and a malformed one is an error', () => {
  assert.deepEqual(parseVerify({ match: false, score: 0.2 }), { match: false, score: 0.2, threshold: null })
  assert.throws(() => parseVerify({ score: 0.2 }), /verdict/)
})

test('a profile the server no longer has is found out by a 404; a delete of one already gone is fine', async () => {
  const { fetcher, seen } = fakeServer({
    'GET /v1/speaker/profiles/p-9': () => ({ status: 404, json: { error: 'gone' } }),
    'DELETE /v1/speaker/profiles/p-9': () => ({ status: 404, json: { error: 'gone' } })
  })
  const api = new SpeakerApi(REALTIME, fetcher)
  assert.equal(await api.hasProfile('p-9'), false)
  await api.deleteProfile('p-9')
  assert.equal(seen[1].method, 'DELETE')
})

test('a delete the server refuses is an error, so the profile is kept', async () => {
  const { fetcher } = fakeServer({ 'DELETE /v1/speaker/profiles/p-9': () => ({ status: 500 }) })
  let message = ''
  try {
    await new SpeakerApi(REALTIME, fetcher).deleteProfile('p-9')
  } catch (err) {
    message = (err as Error).message
  }
  assert.ok(message.includes('HTTP 500'), message)
})

test('each enrolment outcome has a line for the panel', () => {
  assert.ok(qualityLine('good').startsWith('Saved'))
  assert.ok(qualityLine('too_short').startsWith('Too short'))
  assert.ok(qualityLine('noisy').startsWith('Too noisy'))
})

test('the enrolment prompt is a handful of sentences to read aloud', () => {
  assert.ok(ENROL_SENTENCES.length >= 4)
  assert.ok(ENROL_SENTENCES.every((s) => s.endsWith('.')))
})
