// Voice mode for Orca chats. The voice server (OpenAI-Realtime-compatible, in
// its ?agent=external mode) does turn detection, transcription and speech; the
// Orca chat's own agent writes the replies. This worker is the glue:
//   headset mic -> server; finished turn -> `orca agent send` into the chat;
//   the chat's reply (read back with `orca agent read`) -> server -> headset.
// It runs on the desktop, so the audio is this machine's (PipeWire).
import type { OrcaWorkerApi } from 'orca/worker'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { findAnchor, newSpeech, OpeningGate, SpokenLedger, type ReadEntry } from './reply'
import type { BackendInfo, SpeakerCaps, SpeakerPurpose, SpeakerState, VoiceInfo, VoiceState } from './protocol'
import { parseSttModels, sttErrorNotice, sttModelInUse } from './stt'
import { createAec3, createAudioBackend, type Aec3Canceller, type AudioBackend } from './audio'
import { formatServerTest, formatServerTestError, serverSetupError } from './server'
import { TurnDiagnostics } from './diagnostics'
import { judgeTurn, normalise, peakDbfs, phantomReason, SpeechClock, type Prior, type Segment, type Verdict } from './turnfilter'
import { AecDump, dumpWanted } from './aecdump'
import { activeServer, parseServerList } from './servers'
import { ENROL_SECONDS, NO_SPEAKER_CAPS, SpeakerApi, TEST_SECONDS, resamplePcm16, speakerFilterUpdate } from './speaker'
import { ActiveTabReader } from './activetab'
import { describeDevices, listDevices } from './devices'
import { lastReplySpeech, speechPieces } from './replay'
import { ChatLocator, ChatTarget, withVoiceNote, type AnnounceSwitch, type Chat, type TargetMode } from './target'
import { COMMAND_MODE_OFF, COMMAND_MODE_ON, commandKeyAction, entersCommandMode, exitsCommandMode, DEFAULT_WAKE_WORDS, NAV_ARM_MS, NAV_FOLLOW_MS, NAV_LISTEN_MS, NAV_SPEAK_MAX_MS, armsNextTurn, detectNav, navKeyAction, opensFollowUp, parseWakeWords, type NavAnswer, type NavDecision } from './navgate'
import { navOffReply, navigationOn, navigationSettingChanged, requestNav, startNavigation, tellSpoken } from './navigation'
import type { VoiceControl } from './nav/index.ts'
import { UnpromptedReader, type Speech } from './unprompted'
import {
  RECORD_MAX_SECONDS_DEFAULT,
  RECORD_MIN_MS,
  RecordGate,
  Recorder,
  TurnSpans,
  commandForWorkspace,
  remoteAliases,
  repoIdOf,
  cueTone,
  mergedStopCut,
  parseRecordCommands,
  uploadRecording,
  workspaceKeys,
  type RecordAction,
  type RecordCommand,
  type WorkspaceInfo
} from './recording'

const RATE = 24000
// The answer is sent before its audio comes back: wait this long for the first of it before closing.
const NAV_SPEAK_GRACE_MS = 1500
const TAB_POLL_MS = 1000
// How long after the user stops talking a live line with no final text is taken down.
const LIVE_DROP_MS = 10000
const STATUS_ID = 'voice'
const POLL_MS = 700
// How often the chat is looked at for messages nobody asked for (see unprompted.ts).
const UNPROMPTED_MS = 1000
const REPLY_TIMEOUT_MS = 15 * 60 * 1000
// Empty means the server's own default: no `voice` is sent, so it picks.
const DEFAULT_VOICE = ''
export type AckKind = 'question' | 'request' | 'closing' | 'other'
// Setting key and default phrases per kind of turn. `ackPhrases` (the original list) is "other".
export const ACK_SETTINGS: Record<AckKind, { key: string; phrases: string[] }> = {
  question: { key: 'ackQuestion', phrases: ['Good question, one sec.', 'Let me think.', 'Hmm, let me see.', 'One moment.'] },
  request: { key: 'ackRequest', phrases: ['On it.', 'Sure, on it.', 'Okay, doing that now.', 'Got it, give me a moment.', 'Right, on it.'] },
  closing: { key: 'ackClosing', phrases: ['Okay.', 'Sure.', 'Cool.', 'Alright.'] },
  other: { key: 'ackPhrases', phrases: ['Mm-hm.', 'Right.', 'Okay, one sec.', 'Got it.'] }
}
export const DEFAULT_ACKS = ACK_SETTINGS.other.phrases
const ACK_KINDS = Object.keys(ACK_SETTINGS) as AckKind[]

const CLOSING =
  /^(?:(?:oh|ah|um|uh|yeah|yes|no|right|well|so)[,.]?\s+)*(?:ok(?:ay)?|cool|great|nice|perfect|lovely|thanks|thank you|cheers|fine|alright|all right|sure|got it|sounds good|no worries|never ?mind|don'?t worry|that'?s (?:fine|good|great|ok(?:ay)?|cool|perfect|it)|fair enough|makes sense)\b/i
const POLITE_REQUEST = /^(?:(?:oh|ah|um|uh|yeah|ok(?:ay)?|right|so|and|also)[,.]?\s+)*(?:can|could|would|will) you\b|\bplease\b|^(?:i(?:'d| would) like|i want|let'?s|go ahead)\b/i
const IMPERATIVE =
  /^(?:(?:oh|ah|um|uh|yeah|ok(?:ay)?|right|so|and|also|now)[,.]?\s+)*(?:check|make|add|fix|run|look|tell|send|build|change|show|open|try|remove|delete|do|put|set|switch|update|write|create|start|stop|find|read|give|use|move|rename|test|deploy|install|commit|push|explain|summari[sz]e|draft|ask)\b/i
const QUESTION_START =
  /^(?:(?:oh|ah|um|uh|yeah|ok(?:ay)?|right|so|and|but|also|wait)[,.]?\s+)*(?:what|why|how|when|where|who|which|whose|is|are|was|were|do|does|did|have|has|had|should|shall|might|may|am)\b/i

// What kind of turn this was, for picking an acknowledgement that fits. Rules, not a model: a
// wrong pick is only slightly jarring, and the transcriber's punctuation does most of the work.
export function classifyTurn(text: string): AckKind {
  const t = text.trim()
  if (!t) return 'other'
  const words = t.split(/\s+/).length
  const question = /\?\s*$/.test(t)
  // A request wins over a leading "okay": "Okay, so make the panel smaller" asks for something.
  if (POLITE_REQUEST.test(t) || IMPERATIVE.test(t)) return 'request'
  if (!question && words <= 12 && CLOSING.test(t)) return 'closing'
  if (question || QUESTION_START.test(t)) return 'question'
  return 'other'
}
let lastAck = ''

// One phrase per line from the setting; never the same phrase twice in a row.
export function pickAck(phrases: readonly string[] = DEFAULT_ACKS, random: () => number = Math.random): string {
  const list = phrases.map((p) => p.trim()).filter(Boolean)
  if (!list.length) return ''
  const choices = list.length > 1 ? list.filter((p) => p !== lastAck) : list
  lastAck = choices[Math.floor(random() * choices.length)]
  return lastAck
}
const ACK_DEADLINE_MS = 1000
// A "Now talking to …" that takes longer than this to record would land on top of whatever the
// person does next; it is skipped (and cached for next time).
const ANNOUNCE_DEADLINE_MS = 1500
const DIAG_EVERY_MS = 30_000
const DIDNT_CATCH = "Sorry, I didn't catch that."
// How long after cutting a reply off a rejected turn still counts as the interruption.
const INTERRUPT_GRACE_MS = 6000
// No default: a newcomer's server is their own, and the panel walks them through setting it.
const DEFAULT_SERVER = ''

// The server voice uses: the one picked in the panel from the Voice servers list (see servers.ts).
async function serverInUse(): Promise<string> {
  return activeServer(await setting('serverUrl', DEFAULT_SERVER), parseServerList(await setting('servers', '')))
}
// Sent once per chat, in front of the first thing said to it, so the agent knows how its replies
// are used. Visible in the chat; kept short.
// Goes after the first thing said to a chat, not before: Orca names a new chat (and its tab) from
// the first words of its first message, which would otherwise all be "[Voice mode: …".
const VOICE_NOTE =
  "[Voice mode: I'm speaking, so my words may contain transcription errors; your replies are read aloud. "
  + 'Start with what I should hear: short and conversational. '
  + 'Put anything detailed (lists, code, findings) after a line containing only ---; only the part above that line is read out.]'

// Shared by every reply and every session: see reply.ts for why progress is not per reply.
const ledger = new SpokenLedger()

let orca: OrcaWorkerApi
let deviceTimer: ReturnType<typeof setTimeout> | null = null
let session: VoiceSession | null = null
// The muteSpeech setting: replies are not played (the chat still gets them).
let speechMuted = false

export default function activate(api: OrcaWorkerApi): void {
  orca = api
  setStatus('off')
  orca.commands.register('voice-chat.toggle', async () => (await toggle()).message)
  orca.commands.register('voice-chat.talk', async () => talk())
  orca.commands.register('voice-chat.pin', async () => togglePin())
  orca.commands.register('voice-chat.nav', async () => navKey())
  orca.commands.register('voice-chat.command', async () => commandKey())
  // The Voice panel's controls: palette commands, and by voice when navigation is on ("Orca, pin to this chat").
  for (const [id, run] of Object.entries(PANEL_COMMANDS)) orca.commands.register(id, async () => run())
  // Navigation (experimental, src/nav/): wired in now, started only when its setting is on.
  startNavigation(api, {
    cliPath: async () => cliPath(await setting('cliPath', '')),
    controls: Object.fromEntries(Object.entries(PANEL_COMMANDS).map(([id, run]) => [id.replace(/^voice-chat\./, ''), run])) as Record<VoiceControl, () => Promise<string>>
  })
  // An event, not a poll: Orca tells us each time focus moves, so an idle session costs nothing.
  orca.events.on('workspace.changed', ({ context }) => session?.focusChanged(context))
  orca.panels.handle('voice.talk', async () => ({ message: await talk() }))
  // Record the acknowledgements as soon as the plugin loads (cached on disk, so normally a no-op).
  void prepareAcksFromSettings()
  // Patience and turn taking apply live to an open session.
  void setting('muteSpeech', false).then((v) => (speechMuted = v === true))
  orca.settings.onDidChange(({ key }) => {
    if (key === 'muteSpeech') void setting('muteSpeech', false).then((v) => (speechMuted = v === true))
    if (key === 'voice' || key.startsWith('ack') || key === 'acknowledge' || key === 'serverUrl' || key === 'servers') void prepareAcksFromSettings()
    if (session && (key === 'serverUrl' || key === 'servers')) void serverInUse().then((u) => session?.switchServer(u))
    if (session && (key === 'patience' || key === 'turnTaking')) void session.applyTurnSettings()
    if (session && (key === 'acknowledge' || key.startsWith('ack'))) void session.loadAcks()
    if (session && key.startsWith('nav')) void session.loadNavSettings()
    if (session && key.startsWith('record')) void session.loadRecordSettings()
    navigationSettingChanged(key)
    if (session && key === 'sttModel') void setting('sttModel', '').then((m) => session?.applySttModel(m))
    if (session && key === 'targetMode') void targetMode().then((m) => session?.setMode(m))
    if (session && (key === 'deviceMatch' || key === 'outputMatch' || key === 'echoCancellation')) {
      // Typed in Settings, this fires per keystroke: reopen once the typing stops.
      if (deviceTimer) clearTimeout(deviceTimer)
      deviceTimer = setTimeout(() => void session?.restartAudio(), 1000)
    }
    if (session && key === 'announceSwitch') void announceSwitch().then((v) => session?.setAnnounceSwitch(v))
    if (key === 'speakerFilter' || key === 'speakerProfileId') void session?.sendSpeakerFilter()
  })
  orca.panels.handle('voice.toggle', async () => toggle())
  orca.panels.handle('voice.state', async () => voiceState())
  orca.panels.handle('devices.list', async () => listDevices())
  orca.panels.handle('voice.replay', async () => ({ message: session ? await session.replay() : 'Voice is off' }))
  orca.panels.handle('voices.list', async () => {
    const current = await setting('voice', DEFAULT_VOICE)
    if (!(await serverInUse())) return { voices: [], backends: [], current }
    try {
      const res = await fetch(voicesUrl(await serverInUse()), { signal: AbortSignal.timeout(8000) })
      const body = (await res.json()) as { voices?: VoiceInfo[]; backends?: BackendInfo[] }
      return { voices: body.voices ?? [], backends: body.backends ?? [], current }
    } catch (err) {
      return { voices: [], backends: [], current, error: `Can't load voices: ${err instanceof Error ? err.message : String(err)}` }
    }
  })
  orca.panels.handle('server.test', async () => {
    const server = await serverInUse()
    const missing = serverSetupError(server)
    if (missing) return { ok: false, message: missing }
    try {
      const res = await fetch(voicesUrl(server), { signal: AbortSignal.timeout(8000) })
      return formatServerTest(res.status, res.ok ? await res.json().catch(() => null) : null)
    } catch (err) {
      return formatServerTestError(err)
    }
  })
  orca.panels.handle('stt.list', async () => {
    const current = await setting('sttModel', '')
    if (!(await serverInUse())) return { models: [], default: '', current }
    try {
      const res = await fetch(sttModelsUrl(await serverInUse()), { signal: AbortSignal.timeout(8000) })
      // A 404 has no JSON worth reading (an older server); parse the status first.
      const body = res.ok ? await res.json().catch(() => null) : null
      return { ...parseSttModels(res.status, body), current }
    } catch (err) {
      return { models: [], default: '', current, error: `Can't load speech-to-text models: ${err instanceof Error ? err.message : String(err)}` }
    }
  })
  orca.panels.handle('stt.apply', async ({ model }) => ({ live: (await session?.applySttModel(model)) ?? false }))
  orca.panels.handle('voice.apply', async ({ voice }) => ({ live: session?.setVoice(voice) ?? false }))
  orca.panels.handle('speaker.state', async (input) => speakerState(!!input?.refresh))
  orca.panels.handle('speaker.record', async ({ purpose }) => {
    const problem = await startTake(purpose).catch((err: unknown) => errorText(err))
    return { ok: problem === null, message: problem ?? 'Recording' }
  })
  orca.panels.handle('speaker.stop', async () => {
    if (!take) return { ok: false }
    await finishTake()
    return { ok: true }
  })
  orca.panels.handle('speaker.delete', async () => deleteProfile())
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// ---- Speaker verification ("Only respond to my voice") -------------------------------------
// The server's answer on what it offers, by realtime URL. Refreshed each time a session connects.
const speakerCapsByServer = new Map<string, SpeakerCaps>()

async function speakerCapsFor(server: string, refresh = false): Promise<SpeakerCaps> {
  if (!server) return NO_SPEAKER_CAPS
  const known = speakerCapsByServer.get(server)
  if (known && !refresh) return known
  try {
    const caps = await new SpeakerApi(server).capabilities()
    speakerCapsByServer.set(server, caps)
    return caps
  } catch {
    // Unreachable: keep what was known, else hide the feature until a connection says otherwise.
    return known ?? NO_SPEAKER_CAPS
  }
}

// One recording at a time: an enrolment (saved as the profile) or a test (checked against it).
// Audio comes from the running voice session's mic, else from a mic opened for the take alone.
type Take = {
  purpose: SpeakerPurpose
  startedAt: number
  total: number
  frames: Buffer[]
  source: 'session' | 'own'
  stopOwn: () => void
}
let take: Take | null = null
let takeTimer: ReturnType<typeof setInterval> | null = null
let takeStarting = false
const PROGRESS_MS = 500
// The mic's sample rate (RATE) is 24 kHz; profiles are 16 kHz.
const PROFILE_RATE = 16000

// Each mic frame goes to a take only from that take's own source, so a session that starts
// mid-take doesn't double the audio.
function takeMic(source: 'session' | 'own', frame: Buffer): void {
  if (take?.source === source) take.frames.push(frame)
}

// While a take records from the session's mic, its frames don't go on to the server: the words read
// aloud would otherwise come out as a turn in the chat.
function takingSessionMic(): boolean {
  return take?.source === 'session'
}

// Null when the take started; else why it can't.
async function startTake(purpose: SpeakerPurpose): Promise<string | null> {
  if (take || takeStarting) return 'Already recording'
  const server = await serverInUse()
  const missing = serverSetupError(server)
  if (missing) return missing
  if (!(await speakerCapsFor(server)).available) return "This server doesn't offer speaker verification"
  if (purpose === 'test' && !(await setting('speakerProfileId', ''))) return 'Record your voice first'
  takeStarting = true
  try {
    let source: 'session' | 'own' = 'session'
    let stopOwn = (): void => undefined
    if (!session) {
      source = 'own'
      const audio = createAudioBackend({ log: (m) => orca.log(m) })
      audio.on('mic', (frame) => takeMic('own', frame))
      audio.on('ended', (reason) => {
        orca.log(`recording stopped: ${reason}`)
        void finishTake()
      })
      await audio.start({ rate: RATE, device: await setting('deviceMatch', ''), outputDevice: await setting('outputMatch', '') })
      stopOwn = () => audio.stop()
    }
    const total = (purpose === 'enrol' ? ENROL_SECONDS : TEST_SECONDS) * 1000
    take = { purpose, startedAt: Date.now(), total, frames: [], source, stopOwn }
    takeTimer = setInterval(() => {
      const t = take
      if (!t) return
      const elapsed = Date.now() - t.startedAt
      if (elapsed >= t.total) void finishTake()
      else postPanel('speaker.progress', { purpose: t.purpose, elapsed, total: t.total })
    }, PROGRESS_MS)
    postPanel('speaker.progress', { purpose, elapsed: 0, total })
    return null
  } finally {
    takeStarting = false
  }
}

// Ends the take: uploads the clip (enrol or test) and posts what the server said.
async function finishTake(): Promise<void> {
  const t = take
  if (!t) return
  take = null
  if (takeTimer) clearInterval(takeTimer)
  takeTimer = null
  t.stopOwn()
  try {
    const pcm = resamplePcm16(Buffer.concat(t.frames), RATE, PROFILE_RATE)
    if (!pcm.length) throw new Error('No audio came from the microphone')
    const api = new SpeakerApi(await serverInUse())
    const clip = wav(pcm, PROFILE_RATE)
    if (t.purpose === 'enrol') await enrolClip(api, clip, Math.round(pcm.length / (2 * PROFILE_RATE)))
    else await testClip(api, clip)
  } catch (err) {
    postPanel('speaker.result', { purpose: t.purpose, ok: false, error: errorText(err) })
  }
}

async function enrolClip(api: SpeakerApi, clip: Buffer, seconds: number): Promise<void> {
  const made = await api.createProfile([clip])
  if (made.quality !== 'good') {
    // Not kept: a profile from a poor take would make the filter worse than none.
    void api.deleteProfile(made.profileId).catch(() => undefined)
    postPanel('speaker.result', { purpose: 'enrol', ok: true, quality: made.quality, message: made.message, seconds: made.seconds || seconds })
    return
  }
  const old = await setting('speakerProfileId', '')
  await orca.settings.set('speakerProfileId', made.profileId)
  if (old && old !== made.profileId) void api.deleteProfile(old).catch(() => undefined)
  postPanel('speaker.result', { purpose: 'enrol', ok: true, quality: 'good', message: made.message, seconds: made.seconds || seconds })
}

async function testClip(api: SpeakerApi, clip: Buffer): Promise<void> {
  const profileId = await setting('speakerProfileId', '')
  if (!profileId) throw new Error('Record your voice first')
  const r = await api.verify(profileId, clip)
  postPanel('speaker.result', { purpose: 'test', ok: true, match: r.match, score: r.score, threshold: r.threshold })
}

async function speakerState(refresh = false): Promise<SpeakerState> {
  const server = await serverInUse()
  const profileId = await setting('speakerProfileId', '')
  const caps = await speakerCapsFor(server, refresh)
  // Only a server that says the profile is gone counts as gone.
  const saved = caps.available && profileId ? await new SpeakerApi(server).hasProfile(profileId).catch(() => true) : !!profileId
  return {
    available: caps.available,
    minEnrolSeconds: caps.minEnrolSeconds,
    enrolSeconds: ENROL_SECONDS,
    testSeconds: TEST_SECONDS,
    profileId,
    saved,
    filterOn: await setting('speakerFilter', false),
    recording: take?.purpose ?? null
  }
}

// Removes the profile from the server, then forgets it and turns the filter off. If the server
// can't be reached the profile is kept, so a second try can still delete it.
async function deleteProfile(): Promise<{ ok: boolean; message: string }> {
  if (take) return { ok: false, message: 'Wait for the recording to finish' }
  const id = await setting('speakerProfileId', '')
  if (id) {
    try {
      await new SpeakerApi(await serverInUse()).deleteProfile(id)
    } catch (err) {
      return { ok: false, message: `Couldn't delete it from the server: ${errorText(err)}. The profile is still set.` }
    }
  }
  await orca.settings.set('speakerFilter', false)
  await orca.settings.set('speakerProfileId', '')
  return { ok: true, message: 'Voice profile deleted' }
}

async function ackList(kind: AckKind): Promise<string[]> {
  const { key, phrases } = ACK_SETTINGS[kind]
  return String(await setting(key, phrases.join('\n')))
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
}

async function prepareAcksFromSettings(): Promise<void> {
  if (!(await setting('acknowledge', true))) return
  const phrases: string[] = []
  for (const kind of ACK_KINDS) phrases.push(...(await ackList(kind)))
  await acks.prepare(await serverInUse(), await setting('voice', DEFAULT_VOICE), phrases)
}

// Acknowledgement audio, recorded once per voice and phrase and kept on disk
// (~/.cache/orca-voice-chat/acks), so neither starting voice mode nor restarting Orca re-records it.
class AckCache {
  private mem = new Map<string, Buffer>()
  private readonly dir = join(homedir(), '.cache', 'orca-voice-chat', 'acks')
  private inflight = new Map<string, Promise<void>>()

  private key(voice: string, phrase: string): string {
    return createHash('sha256').update(`${voice}\n${phrase}`).digest('hex').slice(0, 24)
  }

  has(voice: string, phrase: string): boolean {
    return this.get(voice, phrase) !== undefined
  }

  get(voice: string, phrase: string): Buffer | undefined {
    const k = this.key(voice, phrase)
    const hit = this.mem.get(k)
    if (hit) return hit
    try {
      const pcm = readFileSync(join(this.dir, `${k}.pcm`))
      this.mem.set(k, pcm)
      return pcm
    } catch {
      return undefined
    }
  }

  async prepare(server: string, voice: string, phrases: readonly string[]): Promise<void> {
    if (!server) return
    const url = speechUrl(server)
    for (const phrase of phrases) {
      const k = this.key(voice, phrase)
      if (this.has(voice, phrase)) continue
      let job = this.inflight.get(k)
      if (!job) {
        job = (async () => {
          try {
            const res = await fetch(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ model: 'tts', ...(voice ? { voice } : {}), input: phrase, response_format: 'pcm' }),
              signal: AbortSignal.timeout(20000)
            })
            if (!res.ok) return
            const pcm = Buffer.from(await res.arrayBuffer())
            if (pcm.length < 1000) return
            mkdirSync(this.dir, { recursive: true })
            writeFileSync(join(this.dir, `${k}.pcm`), pcm)
            this.mem.set(k, pcm)
          } catch {
            /* the phrase is sent as reply text instead */
          } finally {
            this.inflight.delete(k)
          }
        })()
        this.inflight.set(k, job)
      }
      await job
    }
  }
}

const acks = new AckCache()

// Speech for any text, not cached: what replay says.
async function synthesize(server: string, voice: string, text: string): Promise<Buffer> {
  const res = await fetch(speechUrl(server), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'tts', ...(voice ? { voice } : {}), input: text, response_format: 'pcm' }),
    signal: AbortSignal.timeout(60000)
  })
  if (!res.ok) throw new Error(`speech: HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

export function voicesUrl(realtime: string): string {
  const u = new URL(realtime)
  u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'
  u.pathname = '/v1/audio/voices'
  u.search = ''
  return u.toString()
}

export function sttModelsUrl(realtime: string): string {
  const u = new URL(realtime)
  u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'
  u.pathname = '/v1/audio/transcription-models'
  u.search = ''
  return u.toString()
}

function postPanel(
  event: 'voice.heard' | 'voice.hearing' | 'voice.heard.dropped' | 'voice.heard.sent' | 'speaker.progress' | 'speaker.result' | 'speaker.rejected',
  payload: any
): void {
  void Promise.resolve(orca.panels.post(event, payload)).catch(() => undefined)
}

function voiceState(): VoiceState & { aec: boolean; mode: TargetMode; notice: string } {
  return {
    on: session !== null && !session.isNavOnly(),
    chat: session?.chat?.title ?? '',
    chatId: session?.chat?.sessionId ?? '',
    workspace: session?.chat?.workspace ?? '',
    aec: session?.aecOn() ?? false,
    mode: session?.target?.mode ?? 'follow',
    notice: session?.target?.notice ?? '',
    stt: session?.sttInUse ?? '',
    sttNotice: session?.sttNotice ?? '',
    canReplay: !!session?.chat && !session.chat.start,
    replaying: session?.replaying() ?? false,
    mic: session?.deviceNames.mic ?? '',
    speaker: session?.deviceNames.speaker ?? '',
    navArmed: session?.navArmedNow() ?? false,
    commandMode: session?.inCommandMode() ?? false,
    recording: session?.recordingNow() ?? null,
    recordCommand: session?.recordCmd ? { label: session.recordCmd.label, startPhrase: session.recordCmd.startPhrase, stopPhrase: session.recordCmd.stopPhrase } : null,
    recordNote: session?.recordNote ?? null
  }
}

async function announceSwitch(): Promise<AnnounceSwitch> {
  return (await setting('announceSwitch', 'off')) === 'voice' ? 'voice' : 'off'
}

async function steerWhenBusy(): Promise<boolean> {
  return (await setting('whenBusy', 'steer')) !== 'queue'
}

// Whether the chat's agent is mid-turn. The plugin's own reply tracker can't tell: it stops when
// the user interrupts, and the agent may be working on something voice never sent (a background
// task finishing). Without this, talking over an interrupted reply queued the message and left a
// "Steer" button to press.
async function chatWorking(cli: string, chat: Chat): Promise<boolean> {
  try {
    const r = await orcaJson<{ state?: string }>(cli, ['agent', 'read', '--id', chat.sessionId, '--limit', '1', ...chat.envArgs], 4000)
    return r.state === 'working'
  } catch {
    return false
  }
}

async function targetMode(): Promise<TargetMode> {
  return (await setting('targetMode', 'follow')) === 'pinned' ? 'pinned' : 'follow'
}

// The setting is the one source of truth; the session hears the change through onDidChange.
async function togglePin(): Promise<string> {
  const next: TargetMode = (await targetMode()) === 'pinned' ? 'follow' : 'pinned'
  await orca.settings.set('targetMode', next)
  const title = session?.chat?.title
  if (next === 'pinned') return title ? `Voice pinned to ${title}` : 'Voice will stay on the chat it starts in'
  return 'Voice follows the focused workspace'
}

function postState(): void {
  void Promise.resolve(orca.panels.post('voice.state', voiceState())).catch(() => undefined)
}

// Push to talk: the first press starts a turn, the next sends it. Starts voice mode if it is off.
// The main voice key: with automatic turns it switches voice mode on and off; with push to talk
// it starts a turn, and the next press sends it.
async function talk(): Promise<string> {
  if (session?.isNavOnly()) {
    session.stop('stopped')
    return 'Navigation off'
  }
  if ((await setting('turnTaking', 'auto')) !== 'push') return (await toggle()).message
  if (!session) {
    const r = await toggle()
    if (!r.on) return r.message
  }
  return session ? session.talkPress() : 'Voice is off'
}

// The nav key: the next turn is a navigation command, not dictation. In push to talk it also
// starts the turn, and the next press sends it. Starts voice mode if it is off, as the talk key does.
async function navKey(): Promise<string> {
  // Navigation off: the key does nothing (Orca's keybindings can't follow a setting).
  if (!(await navigationOn())) return navOffReply()
  // In command mode every turn is navigation already.
  if (session?.inCommandMode()) return COMMAND_MODE_ON
  const action = navKeyAction({ voiceOn: session !== null, navOnly: session?.isNavOnly() ?? false })
  if (action === 'stop-listening') {
    session?.stop('stopped')
    return 'Navigation off'
  }
  if (action === 'arm') return session ? session.navPress() : 'Voice is off'
  // Voice mode is off: the microphone opens for one navigation turn. No chat is needed.
  const s = new VoiceSession()
  session = s
  try {
    await s.startNavOnly()
    return 'Navigation: say the command'
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    s.stop('error', msg)
    return `Navigation failed: ${msg}`
  }
}

// The Voice panel's controls as commands (and, with navigation on, by voice: nav/voice-controls.ts). Each says what it did.
const setTo = async (key: string, value: string | boolean, said: string): Promise<string> => {
  await orca.settings.set(key, value)
  return said
}
const PANEL_COMMANDS: Record<string, () => Promise<string>> = {
  'voice-chat.pinOn': () => setTo('targetMode', 'pinned', session?.chat ? `Pinned to ${session.chat.title}` : 'Voice will stay on the chat it starts in'),
  'voice-chat.pinOff': () => setTo('targetMode', 'follow', 'Voice follows the focused workspace'),
  'voice-chat.voiceOn': async () => {
    if (session && !session.isNavOnly()) return 'Voice is on'
    session?.stop('stopped')
    return (await toggle()).message
  },
  'voice-chat.voiceOff': async () => {
    if (!session) return 'Voice is off'
    session.stop('stopped')
    return 'Voice off'
  },
  'voice-chat.pushToTalk': () => setTo('turnTaking', 'push', 'Push to talk: Ctrl+Shift+Space to talk, again to send'),
  'voice-chat.openMic': () => setTo('turnTaking', 'auto', 'Open mic: just talk'),
  'voice-chat.patienceSnappy': () => setTo('patience', 'snappy', 'Patience: snappy'),
  'voice-chat.patienceNormal': () => setTo('patience', 'normal', 'Patience: normal'),
  'voice-chat.patiencePatient': () => setTo('patience', 'patient', 'Patience: patient'),
  'voice-chat.muteSpeech': () => setTo('muteSpeech', true, 'Speech muted'),
  'voice-chat.unmuteSpeech': () => setTo('muteSpeech', false, 'Speech on'),
  'voice-chat.openPanel': async () => {
    // Why guarded: stock Orca has no plugin.openPanel; there the panel is opened from the right sidebar.
    if (!orca.host.has('plugin.openPanel')) return 'Open the Voice panel from the right sidebar; this Orca cannot open it for you'
    await orca.host.call('plugin.openPanel', { pluginKey: 'local.voice-chat', panelId: 'voice' })
    return 'Voice panel open'
  }
}

// The command-mode key (sticky): every turn is navigation, with no wake word and nothing sent to a chat,
// until the key is pressed again or "Orca, stop" is said. Works with voice mode on or off; leaving it
// returns to how voice mode was.
async function commandKey(): Promise<string> {
  if (!(await navigationOn())) return navOffReply()
  const action = commandKeyAction({ session: session !== null, commandMode: session?.inCommandMode() ?? false })
  if (action === 'exit') return session ? session.exitCommandMode() : COMMAND_MODE_OFF
  if (action === 'enter') return session ? session.enterCommandMode() : COMMAND_MODE_ON
  const s = new VoiceSession()
  session = s
  try {
    await s.startNavOnly(true)
    return s.enterCommandMode()
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    s.stop('error', msg)
    return `Command mode failed: ${msg}`
  }
}

async function toggle(): Promise<{ on: boolean; message: string }> {
  if (session) {
    session.stop('stopped')
    return { on: false, message: 'Voice off' }
  }
  const missing = serverSetupError(await serverInUse())
  if (missing) return { on: false, message: missing }
  try {
    const s = new VoiceSession()
    session = s
    await s.start()
    postState()
    return { on: true, message: `Voice on: ${s.chat?.title ?? ''}` }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    session?.stop('error', msg)
    void orca.host.call('notifications.show', { title: 'Voice chat', body: msg }).catch(() => undefined)
    return { on: false, message: `Voice failed: ${msg}` }
  }
}

export function deactivate(): void {
  session?.stop('stopped')
}

type Status = 'off' | 'connecting' | 'listening' | 'talking' | 'sending' | 'thinking' | 'speaking' | 'error' | 'navigation' | 'command' | 'recording'

function setStatus(status: Status, title = '', detail = ''): void {
  const label: Record<Status, string> = {
    off: 'Voice',
    connecting: 'Voice: connecting',
    listening: 'Voice: listening',
    talking: 'Voice: talking (press again to send)',
    sending: 'Voice: sending',
    thinking: 'Voice: waiting for reply',
    speaking: 'Voice: speaking',
    error: 'Voice: error',
    navigation: 'Navigation',
    command: 'Command mode',
    recording: 'Recording…'
  }
  const tone =
    status === 'off' ? 'neutral' : status === 'error' || status === 'recording' ? 'danger' : status === 'speaking' ? 'success' : 'accent'
  void orca.host
    .call('statusBar.update', {
      id: STATUS_ID,
      text: title && status !== 'off' ? `${label[status]} · ${title.slice(0, 48)}` : label[status],
      tone,
      icon: status === 'off' ? 'play' : 'stop',
      tooltip: detail || (status === 'off' ? 'Start voice mode in the focused workspace’s chat' : 'Stop voice mode')
    })
    .catch(() => undefined)
}

// ---------------------------------------------------------------- settings

async function setting<T>(key: string, fallback: T): Promise<T> {
  try {
    const v = (await orca.settings.get(key)) as T | undefined
    return v === undefined || v === null || v === '' ? fallback : v
  } catch {
    return fallback
  }
}

function cliPath(configured: string): string {
  if (configured) return configured
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND
  const udp = process.env.ORCA_USER_DATA_PATH
  if (udp && existsSync(join(udp, 'linux-orca-cli-shim', 'orca'))) return join(udp, 'linux-orca-cli-shim', 'orca')
  const local = join(homedir(), '.local', 'bin', 'orca-ide')
  return existsSync(local) ? local : 'orca'
}

// ---------------------------------------------------------------- orca CLI

function run(cmd: string, args: string[], timeoutMs = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && !stdout) reject(new Error(`${args.slice(0, 2).join(' ')}: ${stderr || err.message}`.trim()))
      else resolve(stdout)
    })
  })
}

async function orcaJson<T>(cli: string, args: string[], timeoutMs?: number): Promise<T> {
  const out = await run(cli, [...args, '--json'], timeoutMs)
  const parsed = JSON.parse(out) as { ok: boolean; result?: T; error?: { code?: string; message?: string } }
  if (!parsed.ok) throw new Error(parsed.error?.message ?? parsed.error?.code ?? 'orca command failed')
  return parsed.result as T
}

// Shared by every session, so a paired server's workspace is only searched for once.
const hostCache = new Map<string, { envArgs: string[]; path?: string }>()

// Shared, like the host cache: one read-only handle on Orca's profile for the whole worker.
let tabs: ActiveTabReader | null = null
function activeTabs(): ActiveTabReader {
  return (tabs ??= new ActiveTabReader(undefined, (m) => orca.log(m)))
}

function locator(cli: string): ChatLocator {
  return new ChatLocator(
    {
      listWorkspaces: async () => (await orca.host.call('workspace.list', {})).workspaces,
      cli: (args, timeoutMs) => orcaJson(cli, args, timeoutMs),
      log: (m) => orca.log(m),
      activeChat: (ws) => activeTabs().chatIn(ws)
    },
    hostCache
  )
}

// ---------------------------------------------------------------- one reply

class ReplyTracker {
  cancelled = false
  private touched = new Set<string>()
  private sawUser = false
  private opening = new OpeningGate()
  private timer: ReturnType<typeof setTimeout> | null = null
  private ackTimer: ReturnType<typeof setTimeout> | null = null
  private readonly startedAt = Date.now()
  // The user message this reply is anchored on, as the chat has it; null until it is seen.
  private anchorText: string | null = null
  private ended = false

  constructor(
    private readonly s: VoiceSession,
    readonly itemId: string,
    private readonly sentText: string,
    // Its own chat, not the session's target: focus can move while the reply is still coming, and
    // the reply must still be read from where the turn went.
    readonly chat: Chat
  ) {}

  start(): void {
    this.schedule(POLL_MS)
  }

  hasSpoken(): boolean {
    return this.touched.size > 0
  }

  // Interrupted, or talked over by a new turn: what this reply had started is not picked up again
  // by a later reply, even one that lands on the same messages.
  stop(): void {
    ledger.close(this.touched)
    this.cancelled = true
    this.end()
    if (this.timer) clearTimeout(this.timer)
    if (this.ackTimer) clearTimeout(this.ackTimer)
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => void this.poll(), ms)
  }

  // Once per reply: the messages after its turn are the reply's, so the unprompted reader leaves them.
  private end(): void {
    if (this.ended) return
    this.ended = true
    this.s.voiceEnded(this.chat, this.anchorText)
  }

  private async poll(): Promise<void> {
    if (this.cancelled) return
    let state: string | undefined
    let entries: ReadEntry[] = []
    try {
      const r = await orcaJson<{ state?: string; entries: ReadEntry[] }>(this.s.cli, [
        'agent',
        'read',
        '--id',
        this.chat.sessionId,
        '--limit',
        '40',
        ...this.chat.envArgs
      ])
      state = r.state
      entries = r.entries ?? []
    } catch (err) {
      orca.log(`read failed: ${String(err)}`)
    }
    if (this.cancelled) return
    // Our message is the last user message with this text. Orca may store it slightly differently
    // (whitespace, a steer marker): after a few seconds, settle for the newest user message.
    const at = findAnchor(entries, this.sentText, Date.now() - this.startedAt > 5000)
    if (at >= 0) {
      this.sawUser = true
      this.anchorText = entries[at].text ?? null
    }
    const finished = this.sawUser && state !== undefined && state !== 'working'
    const timedOut = Date.now() - this.startedAt > REPLY_TIMEOUT_MS
    const fresh = at >= 0 ? newSpeech(entries, at, this.chat.sessionId, ledger, this.touched, finished) : []
    for (const piece of this.opening.add(fresh, Date.now(), finished || timedOut)) this.s.replyDelta(this.itemId, `${piece} `)
    if (finished || timedOut) {
      this.s.replyDone(this.itemId)
      this.cancelled = true
      this.end()
      return
    }
    this.schedule(POLL_MS)
  }
}

// ---------------------------------------------------------------- session

// What the nav gate decides for a turn that is not dictation: navigation, an arm, or leaving command mode.
type GateDecision = Exclude<NavDecision, { nav: false }> | { nav: 'exit' } | { nav: 'enter' }

class VoiceSession {
  target: ChatTarget | null = null
  cli = 'orca'
  private ws: WebSocket | null = null
  private audio: AudioBackend | null = null
  private aec: Aec3Canceller | null = null
  private diag = new TurnDiagnostics()
  private diagTimer: ReturnType<typeof setInterval> | null = null
  private dump: AecDump | null = null
  // The PipeWire (or helper) names of the devices in use, and how the panel shows them.
  devices: { input: string | null; output: string | null } = { input: null, output: null }
  deviceNames: { mic: string; speaker: string } = { mic: '', speaker: '' }
  // Orca sends no event when another tab comes to the front: look once a second.
  private tabTimer: ReturnType<typeof setInterval> | null = null
  private reply: ReplyTracker | null = null
  // The server's full transcript per turn, recorded the moment it arrives (before the slow send).
  private heard = new Map<string, string>()
  // Set when the server cancels a turn the user kept talking in: what of the next transcript the
  // chat already has.
  private alreadySent: string | null = null
  private stopped = false
  // Chats that have had VOICE_NOTE, by session id.
  private noted = new Set<string>()
  // The turn the server cancelled (the user kept talking): its continuation goes to the same chat.
  private continues: string | null = null
  private hearing = false
  // The server is still sending a reply's audio; gaps between its chunks are not silence.
  private responding = false
  // A dropped reply's speech is still arriving; it isn't played (see dropStrayReply).
  private muted = false
  // The speaker filter as the server was last told: on, and for which profile.
  private speakerOn = false
  private speakerProfile = ''
  // While a replay plays the mic isn't sent: the server isn't speaking, so it would take the
  // replay's leftover echo for the user talking.
  private replayUntil = 0
  private replayTimer: ReturnType<typeof setTimeout> | null = null
  // Bumped to cancel a replay still fetching its speech.
  private replaySeq = 0
  private replayBusy = false
  private lastStatus: Status = 'connecting'
  private lastDetail = ''
  private partial = new Map<string, string>()
  // Speech time and playback overlap of the turn in progress, for the phantom-word filter.
  private speech = new SpeechClock()
  // The last turn that went to the chat, for dropping a repeat of it.
  private lastSent: Prior | null = null
  // The dropPhantomTurns setting, read at each connect.
  private filterOn = true
  private live = new LiveAudio()
  private liveKey: string | null = null
  private liveTimer: ReturnType<typeof setInterval> | null = null
  private liveBusy = false
  private liveDrop: ReturnType<typeof setTimeout> | null = null
  private liveSeq = 0
  private transcribeUrl = ''
  // The server sends its own live partials since 2026-12-12; ours is only a fallback.
  private serverPartials = false
  private push = false
  ackPhrases: Record<AckKind, string[]> = { question: [], request: [], closing: [], other: [] }
  private talking = false
  private server = ''
  private voice = ''
  // What the server says it transcribes with (session.created / .updated), not what we asked for:
  // a failing model drops back to the default and only these events say so.
  sttInUse = ''
  sttNotice = ''
  // The server's own choice, learnt from session.created before we ask for anything.
  private sttDefault = ''
  // Last model asked for on this connection; null until then. Stops the settings event and the
  // panel's apply (both fire for one pick) from sending it twice.
  private sttSent: string | null = null
  // Navigation (VC-1): a turn that starts with the wake word is navigation (src/nav/), never sent to the chat.
  // The navEnabled ("Navigation (experimental)", off by default) and navWakeWords settings, read at start and when they change.
  private navOn = false
  private navWords = parseWakeWords(DEFAULT_WAKE_WORDS)
  // Armed by "Orca." on its own or by the nav key: the next turn is a command. `until` is
  // Infinity in push to talk, where the arm lasts until that turn.
  private navArmed: { until: number; timer: ReturnType<typeof setTimeout> | null } | null = null
  // Navigation on its own (voice mode off): the mic is open for navigation turns and no chat is involved.
  private navOnly = false
  private navListenTimer: ReturnType<typeof setTimeout> | null = null
  // Sticky command mode (the command-mode key): every turn is navigation until it is left.
  private commandMode = false
  // The Patience setting, and whether turns are ended quickly for a command now (paceForNav).
  private patience = 'patient'
  private fastTurns = false
  // Until when a follow-up command needs no wake word (NAV_FOLLOW_MS after an answer is spoken).
  private navFollowUntil = 0
  // Bumped by every navigation turn: a wait for an older answer's speech to end is dropped.
  private navSeq = 0
  // When the user last stopped talking (speech_stopped), for the turn timings.
  private speechStoppedAt = 0
  // The navigation turn whose spoken answer is awaited, for its timing line.
  private navTiming: { heard: number; stopped: number; asked: number; answered: number; sent: number; said: string } | null = null
  // What the chat says on its own (see unprompted.ts), read for the chat the reader is on.
  private watch = new UnpromptedReader()
  private watchChat: string | null = null
  private watchTimer: ReturnType<typeof setInterval> | null = null
  // Reads and syncs run one at a time, in order, so each read lines up with the one before it.
  private watchChain: Promise<void> = Promise.resolve()
  private tickQueued = false
  // Voice replies still settling which messages they read: nothing unprompted is spoken meanwhile.
  private syncs = 0
  // Custom recording commands (experimental, src/recording.ts). A copy of the mic with its place on the server's
  // clock, each turn's speech span, and the state machine. `recordCmd` is the command for the target's project.
  private recorder = new Recorder(RATE)
  private spans = new TurnSpans()
  private recordGate = new RecordGate({ cut: (span, cmd) => mergedStopCut(this.recorder.slice(span.start, span.end), RATE, cmd.stopPhrase.split(' ').length) })
  private recordOn = false
  private recordCmds: RecordCommand[] = []
  private recordMaxMs = RECORD_MAX_SECONDS_DEFAULT * 1000
  recordCmd: RecordCommand | null = null
  private recordKey = ''
  private recordTimer: ReturnType<typeof setTimeout> | null = null
  private recordSeq = 0
  // The last recording's outcome, for the panel.
  recordNote: { ok: boolean; text: string } | null = null
  // Workspace id -> what it is known by (see workspaceInfo); projects don't move.
  private workspaceInfos = new Map<string, WorkspaceInfo>()

  get chat(): Chat | null {
    return this.target?.chat ?? null
  }

  async start(): Promise<void> {
    setStatus('connecting')
    this.cli = cliPath(await setting('cliPath', ''))
    const ctx = await orca.host.call('workspace.readContext')
    if (!ctx?.workspaceId) throw new Error('Open a workspace first')
    const loc = locator(this.cli)
    const where = { workspaceId: ctx.workspaceId, displayName: ctx.displayName }
    const mode = await targetMode()
    // A workspace with no chat gets one, started when the first turn is sent. Not when pinned:
    // there is nothing to pin to yet.
    let chat = await loc.find(where)
    if (!chat && mode === 'pinned') throw new Error(`No chat in ${ctx.displayName} to pin voice to; open one, or set Target to follow`)
    if (!chat) chat = await loc.unstarted(where)
    if (!chat) throw new Error(`Couldn't find ${ctx.displayName} on this machine or a paired server`)
    this.target = new ChatTarget(
      {
        locate: async (c) => (await loc.find(c)) ?? (await loc.unstarted(c)),
        start: (c) => loc.start(c),
        setTimer: (fn, ms) => setTimeout(fn, ms),
        clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        idle: () => this.idle(),
        changed: () => {
          if (this.stopped) return
          this.status(this.lastStatus, this.lastDetail)
          void this.refreshRecordTarget()
          postState()
        },
        announce: (c) => this.announce(c),
        moved: (_from, to) => this.dropStrayReply(to),
        log: (m) => orca.log(m)
      },
      chat,
      ctx.workspaceId,
      mode,
      await announceSwitch()
    )
    const server = await serverInUse()
    const missing = serverSetupError(server)
    if (missing) throw new Error(missing)
    const voice = await setting('voice', DEFAULT_VOICE)
    this.transcribeUrl = transcriptionsUrl(server)
    // Before connecting, so the speaker side exists by the time the server can send audio; mic
    // frames that arrive before the socket is open are dropped by the mic handler.
    const aecLabel = await this.startAudio()
    this.server = server
    await this.loadAcks()
    await this.loadNavSettings()
    await this.loadRecordSettings()
    await this.connect()
    this.startWatch()
    orca.log(
      `voice on: chat ${chat.sessionId} (${chat.title}) mode=${this.target.mode} mic=${this.devices.input ?? 'default'} out=${this.devices.output ?? 'default'} aec=${aecLabel}`
    )
    this.target.focusChanged({ workspaceId: ctx.workspaceId, displayName: ctx.displayName })
    orca.log(`active chat tab in ${ctx.displayName}: ${activeTabs().chatIn(ctx.workspaceId) ?? 'unknown (newest chat is used)'}`)
    this.tabTimer = setInterval(() => {
      const t = this.target
      const ws = t?.focusedWorkspace()
      if (t && ws && t.mode === 'follow') t.tabShown(activeTabs().chatIn(ws))
    }, TAB_POLL_MS)
    this.checkDump()
    this.diagTimer = setInterval(() => {
      orca.log(this.diag.line(this.aec?.stats() ?? null))
      this.checkDump()
    }, DIAG_EVERY_MS)
    this.status('listening')
  }

  isNavOnly(): boolean {
    return this.navOnly
  }

  // Navigation on its own: the microphone opens for one navigation turn. No workspace, chat or
  // target is needed, and nothing is sent to a chat.
  async startNavOnly(command = false): Promise<void> {
    this.navOnly = true
    this.commandMode = command
    this.cli = cliPath(await setting('cliPath', ''))
    const server = await serverInUse()
    const missing = serverSetupError(server)
    if (missing) throw new Error(missing)
    this.transcribeUrl = transcriptionsUrl(server)
    // Before connecting, as in start(): the speaker must exist before the server can send audio.
    await this.startAudio()
    this.server = server
    await this.loadNavSettings()
    await this.connect()
    this.status('navigation')
    this.listenFor(NAV_LISTEN_MS)
  }

  inCommandMode(): boolean {
    return this.commandMode
  }

  // Sticky command mode: every turn is navigation until exitCommandMode.
  enterCommandMode(): string {
    this.commandMode = true
    this.clearListen()
    this.disarmNav(false)
    this.navFollowUntil = 0
    this.sayLocal(COMMAND_MODE_ON)
    this.status('command')
    this.paceForNav()
    orca.log('command mode on')
    postState()
    return COMMAND_MODE_ON
  }

  // Back to how voice was: voice mode carries on; a microphone opened for command mode closes.
  exitCommandMode(): string {
    if (!this.commandMode) return COMMAND_MODE_OFF
    this.commandMode = false
    this.navFollowUntil = 0
    this.sayLocal(COMMAND_MODE_OFF)
    orca.log('command mode off')
    if (this.navOnly) this.endNavOnly()
    else this.status('listening')
    this.paceForNav()
    postState()
    return COMMAND_MODE_OFF
  }

  // Records what the echo canceller sees while the flag file exists (see aecdump.ts).
  private checkDump(): void {
    const aec = this.aec
    if (!aec) return
    const want = dumpWanted()
    if (want && !this.dump) {
      try {
        const dump = new AecDump()
        this.dump = dump
        aec.tap = (m, r, c) => {
          if (!dump.write(m, r, c)) aec.tap = null
        }
        orca.log(`aec dump: recording to ${dump.dir}`)
      } catch (err) {
        orca.log(`aec dump failed: ${String(err)}`)
      }
    } else if (!want && this.dump) this.endDump()
  }

  private endDump(): void {
    if (this.aec) this.aec.tap = null
    this.dump?.close()
    if (this.dump) orca.log(`aec dump: closed ${this.dump.dir}`)
    this.dump = null
  }

  // Opens the mic and speaker named by the settings, with echo cancellation. Again on a device
  // change, without touching the server connection or the chat target.
  private async startAudio(): Promise<string> {
    const match = await setting('deviceMatch', '')
    const outputMatch = await setting('outputMatch', '')
    const audio = createAudioBackend({ log: (m) => orca.log(m) })
    this.audio = audio
    this.aec = null
    if (await setting('echoCancellation', true)) {
      try {
        this.aec = await createAec3({ inputRate: RATE })
      } catch (err) {
        // Voice still works without it, as it did before there was one; say why in the log.
        orca.log(`echo cancellation unavailable: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Handlers of an audio backend since replaced do nothing.
    const current = () => this.audio === audio && !this.stopped
    audio.on('played', () => current() && this.diag.played())
    audio.on('mic', (frame) => {
      if (!current()) return
      takeMic('session', frame)
      if (takingSessionMic()) return
      this.live.add(frame)
      // While recording the mic always goes to the server, push to talk or not, so the stop phrase is heard.
      const recording = this.recordGate.recording() !== null
      const ws = this.ws
      const open = ws !== null && ws.readyState === WebSocket.OPEN
      const send = open && (recording || ((!this.push || this.talking) && !this.replaying()))
      this.recorder.add(frame, send)
      if (send) ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: frame.toString('base64') }))
    })
    audio.on('ended', (reason) => {
      if (current()) this.stop('error', reason)
    })
    const { input, output, systemEchoCancel } = await audio.start({ rate: RATE, device: match, outputDevice: outputMatch, aec: this.aec ?? undefined })
    this.devices = { input, output }
    if (systemEchoCancel?.direction === 'mic') {
      // The backend closed it: the mic is already cancelled by the system, twice would be worse.
      this.aec = null
      orca.log(`echo cancellation: the mic is ${systemEchoCancel.node}, already echo-cancelled; ours is off`)
    } else if (systemEchoCancel) {
      orca.log(`echo cancellation: the speaker is ${systemEchoCancel.node}, but the mic isn't its cancelled source; ours stays on`)
    }
    void describeDevices(this.devices).then((d) => {
      if (this.audio !== audio) return
      this.deviceNames = d
      postState()
    })
    return this.aec ? 'on' : systemEchoCancel?.direction === 'mic' ? 'system' : 'off'
  }

  // The mic or speaker setting changed: reopen the audio on the new devices, mid-session.
  async restartAudio(): Promise<void> {
    if (this.stopped || !this.audio) return
    this.endDump()
    this.reply?.stop()
    this.endReplay(false)
    const old = this.audio
    this.audio = null
    old.stop()
    try {
      const aec = await this.startAudio()
      orca.log(`audio reopened: mic=${this.devices.input ?? 'default'} out=${this.devices.output ?? 'default'} aec=${aec}`)
      this.checkDump()
      postState()
    } catch (err) {
      this.stop('error', `Couldn't reopen the audio: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // The status bar names the target; when focus moved somewhere without a chat it says the
  // target stayed, so a turn going to the old chat is no surprise.
  private status(status: Status, detail = ''): void {
    // In command mode the resting state says so: the status bar shows "Command mode".
    if (this.commandMode && (status === 'listening' || status === 'navigation')) status = 'command'
    // While recording the status bar says so, whatever else is going on (a reconnect and errors aside).
    const rec = this.recordGate.recording()
    if (rec && status !== 'connecting' && status !== 'error' && status !== 'off') {
      status = 'recording'
      detail = `Recording for ${rec.cmd.label}: say “${rec.cmd.stopPhrase}” to send`
    }
    this.lastStatus = status
    this.lastDetail = detail
    const t = this.target
    if (!t) return setStatus(status, '', detail)
    const title = t.chat.title.slice(0, 32)
    const text = t.mode === 'pinned' ? `pinned · ${title}` : t.notice && !t.chat.start ? `still on ${title}` : title
    // A chat being started says so over the standing notice.
    setStatus(status, text, status === 'sending' && detail ? detail : t.notice || detail)
  }

  focusChanged(ctx: Parameters<ChatTarget['focusChanged']>[0]): void {
    this.target?.focusChanged(ctx)
  }

  setMode(mode: TargetMode): void {
    this.target?.setMode(mode)
  }

  setAnnounceSwitch(v: AnnounceSwitch): void {
    if (this.target) this.target.announceSwitch = v
  }

  // Focus moved to another chat: a reply from the chat left behind stops, unheard or half-said.
  // The chat keeps it; the person reads it there, or goes back and asks.
  private dropStrayReply(to: Chat): void {
    const r = this.reply
    if (!r || r.cancelled || r.chat.sessionId === to.sessionId) return
    orca.log(`focus moved to ${to.title}: dropping the reply from ${r.chat.title}`)
    r.stop()
    this.replyDone(r.itemId)
    // Speech the server already made for it is still on its way: drop it until that response ends.
    if (this.responding) this.muted = true
    this.audio?.flush()
    this.status('listening')
  }

  replaying(): boolean {
    return this.replayBusy || this.replayUntil > Date.now()
  }

  // Says the target chat's last reply again: the spoken part of its newest message, synthesised
  // from the text, so a reply that was never spoken can be heard too. Pressed again, it stops.
  async replay(): Promise<string> {
    if (this.replaying()) {
      this.endReplay()
      return 'Replay stopped'
    }
    const chat = this.target?.chat
    if (!chat || chat.start) return 'No reply to replay yet'
    const seq = ++this.replaySeq
    this.replayBusy = true
    this.status('thinking', `Replaying the last reply from ${chat.title}`)
    postState()
    try {
      const r = await orcaJson<{ entries: ReadEntry[] }>(this.cli, ['agent', 'read', '--id', chat.sessionId, '--limit', '40', ...chat.envArgs])
      const pieces = speechPieces(lastReplySpeech(r.entries ?? []))
      if (!pieces.length) {
        this.endReplay()
        return 'No reply to replay yet'
      }
      this.reply?.stop()
      this.audio?.flush()
      // The next piece is synthesised while this one plays.
      let next = synthesize(this.server, this.voice, pieces[0])
      for (let i = 0; i < pieces.length; i++) {
        const pcm = await next
        if (seq !== this.replaySeq || this.stopped) return 'Replay stopped'
        if (i + 1 < pieces.length) next = synthesize(this.server, this.voice, pieces[i + 1])
        this.audio?.play(pcm)
        if (i === 0) this.status('speaking', 'Replaying the last reply')
        const ms = (pcm.length / 2 / RATE) * 1000
        this.replayUntil = Math.max(this.replayUntil, Date.now()) + ms
      }
      this.replayBusy = false
      const left = this.replayUntil - Date.now() + 300
      this.replayUntil += 300
      if (this.replayTimer) clearTimeout(this.replayTimer)
      this.replayTimer = setTimeout(() => this.endReplay(false), Math.max(0, left))
      return 'Replaying the last reply'
    } catch (err) {
      orca.log(`replay failed: ${String(err)}`)
      if (seq === this.replaySeq) this.endReplay(false)
      return "Couldn't replay the last reply"
    }
  }

  private endReplay(flush = true): void {
    this.replaySeq++
    this.replayBusy = false
    if (this.replayTimer) clearTimeout(this.replayTimer)
    this.replayTimer = null
    this.replayUntil = 0
    if (flush) this.audio?.flush()
    if (!this.stopped) {
      this.status('listening')
      postState()
    }
  }

  // Quiet enough to say "Now talking to …" without talking over anything.
  private idle(): boolean {
    return (
      !this.stopped &&
      !this.talking &&
      !this.hearing &&
      !this.responding &&
      this.recordGate.recording() === null &&
      (this.audio?.queuedSamples() ?? 0) === 0 &&
      (this.reply === null || this.reply.cancelled)
    )
  }

  // Titles vary, so unlike the acks this phrase can't be recorded ahead; it is fetched on demand
  // through the same cache and skipped if it comes too late to still be news.
  private announce(chat: Chat): void {
    const phrase = `Now talking to ${chat.title.slice(0, 80)}`
    const voice = this.voice
    const ready = acks.get(voice, phrase)
    if (ready) return this.playIfIdle(ready)
    const started = Date.now()
    void acks.prepare(this.server, voice, [phrase]).then(() => {
      const pcm = acks.get(voice, phrase)
      if (!pcm || Date.now() - started > ANNOUNCE_DEADLINE_MS) return
      if (this.target?.chat.sessionId !== chat.sessionId) return
      this.playIfIdle(pcm)
    })
  }

  private playIfIdle(pcm: Buffer): void {
    if (this.idle()) this.audio?.play(pcm)
  }

  aecOn(): boolean {
    return this.aec !== null
  }

  // One connection to the voice server. Settings are read fresh each time, so a reconnect also
  // picks up any change.
  // Tells the server whether to filter other voices, and for whose profile. Sent on connecting and
  // whenever the setting or the profile changes. Nothing is sent to a server that doesn't offer it.
  async sendSpeakerFilter(): Promise<void> {
    const profile = await setting('speakerProfileId', '')
    const want = Boolean(profile) && (await setting('speakerFilter', false)) && (await speakerCapsFor(this.server)).available
    if (!want && !this.speakerOn) return
    const id = want ? profile : this.speakerProfile
    this.speakerOn = want
    this.speakerProfile = id
    this.send(speakerFilterUpdate(id, want))
  }

  private async connect(): Promise<void> {
    const url = new URL(this.server)
    url.searchParams.set('agent', 'external')
    const voice = await setting('voice', DEFAULT_VOICE)
    if (voice) url.searchParams.set('voice', voice)
    // Navigation on its own always listens for the end of speech; the server decides it.
    this.push = !this.navOnly && (await setting('turnTaking', 'auto')) === 'push'
    this.filterOn = await setting('dropPhantomTurns', true)
    this.patience = await setting('patience', 'patient')
    // A connection for navigation only (or command mode) is for short commands: snappy from the start.
    this.fastTurns = !this.push && (this.navOnly || this.commandMode)
    url.searchParams.set('patience', this.fastTurns ? 'snappy' : this.patience)
    if (this.push) url.searchParams.set('turn_detection', 'none')
    // With our canceller running, the server's text echo filter only does harm: it dropped a real
    // barge-in whose words happened to be in the reply being spoken.
    if (this.aec) url.searchParams.set('aec', 'client')
    const ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => (ws.close(), reject(new Error(`No answer from ${url.host}`))), 10000)
      ws.addEventListener('open', () => (clearTimeout(t), resolve()), { once: true })
      ws.addEventListener('error', () => (clearTimeout(t), reject(new Error(`Can't reach ${url.host}`))), {
        once: true
      })
    })
    this.ws = ws
    // The server's audio clock starts again at 0 on a new connection.
    this.recorder.reconnected()
    this.spans.clear()
    // A new connection starts on the server's default whatever the last one was on.
    this.sttSent = null
    this.sttNotice = ''
    // A new connection has no filter yet. The server's capabilities are asked for on connecting.
    this.speakerOn = false
    void speakerCapsFor(this.server, true).then(() => this.sendSpeakerFilter())
    ws.addEventListener('message', (ev) => this.onMessage(String(ev.data)))
    ws.addEventListener('close', () => {
      if (this.ws === ws && !this.stopped) void this.reconnect()
    })
    void setting('sttModel', '').then((m) => this.applySttModel(m))
  }

  // The server restarts now and then (a deploy). Keep the session: retry for up to two minutes,
  // then give up. A reply that was being spoken is lost; the chat still has it.
  private async reconnect(): Promise<void> {
    this.ws = null
    this.reply?.stop()
    this.audio?.flush()
    this.endLive()
    this.serverPartials = false
    this.talking = false
    this.hearing = false
    this.responding = false
    this.muted = false
    this.status('connecting', 'The voice server restarted: reconnecting')
    orca.log('voice server closed the connection: reconnecting')
    const until = Date.now() + 120_000
    let wait = 1000
    while (!this.stopped && Date.now() < until) {
      await new Promise((r) => setTimeout(r, wait))
      if (this.stopped) return
      try {
        await this.connect()
        orca.log('reconnected')
        this.status('listening')
        return
      } catch {
        wait = Math.min(wait * 2, 8000)
      }
    }
    if (!this.stopped) this.stop('error', "The voice server didn't come back within two minutes")
  }

  stop(why: 'stopped' | 'error', detail = ''): void {
    if (this.stopped) return
    this.stopped = true
    this.disarmNav()
    this.clearListen()
    // A recording in progress is sent, not lost.
    const rec = this.recordGate.end(this.recorder.now(), 'voice off')
    if (rec.kind === 'stop') void this.finishRecording(rec)
    orca.log(`voice off (${why})`)
    if (this.diagTimer) {
      clearInterval(this.diagTimer)
      orca.log(this.diag.line(this.aec?.stats() ?? null))
    }
    this.diagTimer = null
    this.target?.dispose()
    if (this.tabTimer) clearInterval(this.tabTimer)
    this.tabTimer = null
    this.endDump()
    if (this.replayTimer) clearTimeout(this.replayTimer)
    if (this.watchTimer) clearInterval(this.watchTimer)
    this.watchTimer = null
    this.reply?.stop()
    this.endLive()
    this.audio?.stop()
    // The backend closes it once started; this covers a stop before audio.start was reached.
    this.aec?.close()
    try {
      this.ws?.close()
    } catch {
      /* already closed */
    }
    if (session === this) session = null
    postState()
    if (why === 'error') {
      orca.log(`voice error: ${detail}`)
      setStatus('error', '', detail)
      if (detail) void orca.host.call('notifications.show', { title: 'Voice chat', body: detail }).catch(() => undefined)
      setTimeout(() => {
        if (!session) setStatus('off')
      }, 8000)
    } else setStatus('off')
  }

  // Live text while the user talks. The server only transcribes at the end of a turn, so we
  // transcribe the turn's audio so far ourselves, every ~0.6 s, through its batch endpoint.
  private beginLive(): void {
    if (this.liveKey) return // a pause and resume within one turn: keep going
    this.liveKey = `live-${++this.liveSeq}`
    this.live.startTurn()
    this.liveTimer = setInterval(() => void this.liveTick(), 600)
  }

  private endLive(): void {
    if (this.liveDrop) clearTimeout(this.liveDrop)
    this.liveDrop = null
    if (this.liveTimer) clearInterval(this.liveTimer)
    this.liveTimer = null
    this.liveKey = null
    this.live.endTurn()
  }

  private async liveTick(): Promise<void> {
    const key = this.liveKey
    if (!key || this.liveBusy || !this.transcribeUrl || this.serverPartials) return
    const pcm = this.live.turnAudio()
    if (pcm.length < RATE * 2 * 0.4) return
    this.liveBusy = true
    try {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(wav(pcm))], { type: 'audio/wav' }), 'live.wav')
      form.append('model', 'live')
      const res = await fetch(this.transcribeUrl, { method: 'POST', body: form, signal: AbortSignal.timeout(4000) })
      const body = (await res.json()) as { text?: string }
      if (this.liveKey === key && body.text)
        postPanel('voice.heard', { itemId: key, text: body.text, final: false, at: Date.now() })
    } catch {
      /* live text is best effort */
    } finally {
      this.liveBusy = false
    }
  }

  private send(ev: Record<string, unknown>): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(ev))
  }

  private acked = new Set<string>()
  private interruptedAt = 0

  // Speak a fixed phrase from the local cache (fetched once if missing), outside any reply.
  private sayLocal(phrase: string): void {
    const pcm = acks.get(this.voice, phrase)
    if (pcm) return this.playAck(pcm)
    const voice = this.voice
    void acks.prepare(this.server, voice, [phrase]).then(() => {
      const fresh = acks.get(voice, phrase)
      if (fresh && !this.stopped) this.playAck(fresh)
    })
  }

  // A short phrase so the wait for the agent doesn't read as "it didn't hear me". It is spoken as
  // the start of this turn's reply; the agent's answer follows on.
  private ack(itemId: string, text = ''): void {
    if (this.acked.has(itemId)) return
    const list = this.ackPhrases[classifyTurn(text)]
    if (!list.length) return
    this.acked.add(itemId)
    if (this.acked.size > 50) this.acked.delete(this.acked.values().next().value as string)
    // Play a phrase recorded in advance, straight to the headset: the server holds a short first
    // sentence back until more text arrives, so sending it as reply text comes late.
    const ready = list.filter((p) => acks.has(this.voice, p))
    const phrase = pickAck(ready.length ? ready : list)
    if (!phrase) return
    const pcm = acks.get(this.voice, phrase)
    if (pcm) return this.playAck(pcm)
    // Not recorded yet (a new voice or phrase): fetch just this one now (~0.2 s) and keep it.
    // Sent as reply text instead, the server would hold it back until the answer arrived, so
    // if it isn't here within a second, skip it.
    const voice = this.voice
    const started = Date.now()
    void acks.prepare(this.server, voice, [phrase]).then(() => {
      const late = Date.now() - started > ACK_DEADLINE_MS
      const fresh = acks.get(voice, phrase)
      if (fresh && !late && !this.stopped && !this.replyStarted()) this.playAck(fresh)
    })
  }

  private playAck(pcm: Buffer): void {
    this.audio?.play(pcm)
    this.status('speaking')
  }

  // Whether the agent's reply has begun to be spoken (an acknowledgement after it is pointless).
  private replyStarted(): boolean {
    return this.reply !== null && this.reply.hasSpoken()
  }


  async loadAcks(): Promise<void> {
    const on = await setting('acknowledge', true)
    for (const kind of ACK_KINDS) this.ackPhrases[kind] = on ? await ackList(kind) : []
    this.voice = await setting('voice', DEFAULT_VOICE)
    void acks.prepare(this.server, this.voice, [...Object.values(this.ackPhrases).flat(), DIDNT_CATCH, COMMAND_MODE_ON, COMMAND_MODE_OFF])
  }

  // Another voice server was picked: move this session to it, keeping the audio and the chat.
  async switchServer(url: string): Promise<void> {
    if (this.stopped || !url || url === this.server || serverSetupError(url)) return
    this.reply?.stop()
    this.audio?.flush()
    const old = this.ws
    this.ws = null // its close handler must not start a reconnect to the old server
    try {
      old?.close()
    } catch {
      /* already closed */
    }
    this.server = url
    this.transcribeUrl = transcriptionsUrl(url)
    this.sttSent = null
    this.sttDefault = ''
    this.sttInUse = ''
    this.serverPartials = false
    this.status('connecting', `Switching to ${new URL(url).host}`)
    try {
      await this.loadAcks()
      await this.connect()
      orca.log(`voice server switched to ${url}`)
      this.status('listening')
      postState()
    } catch (err) {
      this.stop('error', `Couldn't connect to ${url}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async applyTurnSettings(): Promise<void> {
    const push = (await setting('turnTaking', 'auto')) === 'push'
    const patience = await setting('patience', 'patient')
    this.push = push
    this.talking = false
    this.patience = patience
    this.fastTurns = false
    this.send({
      type: 'session.update',
      session: { audio: { input: { turn_detection: push ? null : { type: 'server_vad', patience } } } }
    })
    this.paceForNav()
    this.status('listening', push ? 'Push to talk: Ctrl+Shift+Space to talk, again to send' : '')
  }

  // While the next turn is surely a command (armed, a question asked, command mode, navigation on its own),
  // the server ends turns quickly ("snappy"): a command is short, and waiting out a pause is most of its
  // delay. Back to the Patience setting once that ends. Automatic turn taking only.
  private paceForNav(): void {
    const fast = !this.push && (this.commandMode || this.navOnly || this.navArmed !== null)
    if (fast === this.fastTurns || !this.ws || this.ws.readyState !== WebSocket.OPEN) return
    this.fastTurns = fast
    const patience = fast ? 'snappy' : this.patience
    this.send({ type: 'session.update', session: { audio: { input: { turn_detection: { type: 'server_vad', patience } } } } })
    orca.log(`turn detection: ${patience}${fast ? ' (a command is next)' : ''}`)
  }

  talkPress(): string {
    if (!this.talking) {
      this.audio?.flush() // talking over a reply stops it
      this.send({ type: 'input_audio_buffer.clear' })
      this.talking = true
      // In push to talk the key presses are the turn's span (there are no speech events).
      this.spans.started(this.recorder.now())
      if (!this.recordGate.recording()) {
        this.target?.latch()
        this.beginLive()
      }
      postPanel('voice.hearing', { speaking: true })
      this.status('talking', 'Press Ctrl+Shift+Space again to send')
      return 'Talking: press again to send'
    }
    this.talking = false
    this.spans.stopped(this.recorder.now())
    postPanel('voice.hearing', { speaking: false })
    this.send({ type: 'input_audio_buffer.commit' })
    this.status('sending')
    return 'Sent'
  }

  // `wanted` is the sttModel setting: '' means the server's default. Going back to it needs the
  // default's id, since the server has no "reset" and keeps the last model we named. Resolves to
  // whether a connection was there to tell.
  async applySttModel(wanted: string): Promise<boolean> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    let id = wanted
    if (!id) {
      if (this.sttSent === null) return true // never moved off the default
      id = this.sttDefault
      if (!id) {
        try {
          const res = await fetch(sttModelsUrl(this.server), { signal: AbortSignal.timeout(5000) })
          id = parseSttModels(res.status, res.ok ? await res.json().catch(() => null) : null).default
        } catch {
          /* handled below */
        }
      }
      if (!id) return true
    }
    if (id === this.sttSent || (this.sttSent === null && id === this.sttInUse)) return true
    this.sttSent = id
    this.sttNotice = ''
    this.send({ type: 'session.update', session: { audio: { input: { transcription: { model: id } } } } })
    postState()
    return true
  }

  setVoice(voice: string): boolean {
    this.voice = voice
    void acks.prepare(this.server, voice, Object.values(this.ackPhrases).flat())
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    this.send({ type: 'session.update', session: { audio: { output: { voice } } } })
    return true
  }

  replyDelta(itemId: string, delta: string): void {
    this.status('speaking')
    this.send({ type: 'external.reply.delta', item_id: itemId, delta })
  }

  replyDone(itemId: string): void {
    this.send({ type: 'external.reply.done', item_id: itemId })
  }

  // Looks at the chat for new messages while voice is on. The first look only takes in what is
  // there; nothing before it is read.
  private startWatch(): void {
    this.queueTick()
    this.watchTimer = setInterval(() => this.queueTick(), UNPROMPTED_MS)
  }

  private queueTick(): void {
    if (this.tickQueued || this.stopped) return
    this.tickQueued = true
    this.enqueueWatch(async () => {
      this.tickQueued = false
      await this.watchTick()
    })
  }

  private enqueueWatch(job: () => Promise<void>): void {
    this.watchChain = this.watchChain.then(job).catch((err) => orca.log(`unprompted: ${String(err)}`))
  }

  private async watchTick(): Promise<void> {
    const chat = this.chat
    if (this.stopped || !chat || chat.start) return
    const r = await this.readChat(chat)
    if (this.stopped || this.chat?.sessionId !== chat.sessionId) return
    if (this.watchChat !== chat.sessionId) {
      // A chat we were not reading (voice just on, or focus moved): its history is not read.
      this.watchChat = chat.sessionId
      this.watch = new UnpromptedReader()
    }
    const now = Date.now()
    this.watch.observe(r.entries, now)
    if (!this.quietForWatch()) return
    for (const p of this.watch.speak(r.state !== undefined && r.state !== 'working', now)) this.speakUnprompted(p)
  }

  // A voice reply has ended (finished, cut off, or superseded). The messages after its turn were
  // its own, so they are closed for the unprompted reader before it looks at them again.
  voiceEnded(chat: Chat, anchorText: string | null): void {
    if (this.stopped || anchorText === null) return
    this.syncs++
    this.enqueueWatch(async () => {
      try {
        const r = await this.readChat(chat)
        if (this.watchChat !== chat.sessionId) return
        const at = findAnchor(r.entries, anchorText, false)
        this.watch.observe(r.entries, Date.now(), at >= 0 ? at : undefined)
      } finally {
        this.syncs--
      }
    })
  }

  private quietForWatch(): boolean {
    return this.syncs === 0 && this.idle()
  }

  private speakUnprompted(p: Speech): void {
    if (p.text) this.replyDelta(p.id, `${p.text} `)
    if (p.final) this.replyDone(p.id)
  }

  private async readChat(chat: Chat): Promise<{ entries: ReadEntry[]; state?: string }> {
    const r = await orcaJson<{ state?: string; entries: ReadEntry[] }>(this.cli, [
      'agent',
      'read',
      '--id',
      chat.sessionId,
      '--limit',
      '40',
      ...chat.envArgs
    ])
    return { entries: r.entries ?? [], state: r.state }
  }

  private onMessage(raw: string): void {
    let ev: Record<string, any>
    try {
      ev = JSON.parse(raw)
    } catch {
      return
    }
    this.diag.event(ev)
    if (ev.type === 'input_audio_buffer.speech_started' || ev.type === 'conversation.item.input_audio_transcription.completed')
      orca.log(`${ev.type}${ev.transcript ? `: ${ev.transcript}` : ''}`)
    switch (ev.type) {
      case 'input_audio_buffer.speech_started':
        this.speech.started(ev, this.playingNow())
        this.spans.started(this.serverSample(ev.audio_start_ms), itemIdOf(ev))
        this.hearing = true
        if (this.liveDrop) clearTimeout(this.liveDrop)
        // While recording, humming and whistling are not a turn for anyone: no target, no live text.
        if (this.recordGate.recording()) break
        this.target?.latch()
        postPanel('voice.hearing', { speaking: true })
        this.beginLive()
        break
      case 'input_audio_buffer.speech_stopped':
        this.speechStoppedAt = Date.now()
        this.speech.stopped(ev, this.playingNow())
        this.spans.stopped(this.serverSample(ev.audio_end_ms), itemIdOf(ev))
        this.hearing = false
        postPanel('voice.hearing', { speaking: false })
        // Fallback for servers that drop a turn silently instead of sending
        // input_audio_transcription.failed: if no final text follows, take the live line down.
        // Generous: with Patience at patient the server waits out a pause before it transcribes,
        // and a shorter wait took the line down just before the final text put it back (a flicker).
        if (this.liveDrop) clearTimeout(this.liveDrop)
        this.liveDrop = setTimeout(() => {
          const key = this.liveKey
          if (!key) return
          this.endLive()
          // A server that drops turns silently never sends `failed`: without this the latch
          // would hold and the next turn would go to wherever this one was aimed.
          this.target?.unlatch()
          postPanel('voice.heard.dropped', { itemId: key })
        }, LIVE_DROP_MS)
        break
      case 'input_audio_buffer.speaker_rejected': {
        // Someone else's voice: the server drops the segment, so no transcript comes for it. Take its
        // live line down and let go of the target, as a failed transcript would.
        this.speech.take()
        this.spans.take(itemIdOf(ev), this.recorder.now())
        if (this.liveDrop) clearTimeout(this.liveDrop)
        this.liveDrop = null
        const key = this.liveKey
        this.endLive()
        this.target?.unlatch()
        if (key) postPanel('voice.heard.dropped', { itemId: key })
        postPanel('speaker.rejected', { score: Number(ev.score ?? 0) })
        break
      }
      case 'conversation.item.input_audio_transcription.delta': {
        // Live partials, if the server sends them: append to what we have for this turn.
        this.serverPartials = true
        const id = String(ev.item_id)
        const so_far = (this.partial.get(id) ?? '') + String(ev.delta ?? '')
        this.partial.set(id, so_far)
        if (!this.liveKey) this.beginLive()
        postPanel('voice.heard', { itemId: this.liveKey ?? id, text: this.unsent(so_far), final: false, at: Date.now() })
        break
      }
      // No acknowledgement on input_audio_buffer.committed: it now comes before transcription, for
      // echoes and noise too, so acking there spoke "let me check" over turns the server then
      // threw away. The transcript follows ~0.1 s later; the ack waits for it.
      case 'conversation.item.input_audio_transcription.failed': {
        // The server heard no usable speech (echo, filler, noise): take the live line down now
        // rather than when the fallback timer fires.
        orca.log(`turn dropped: ${ev.error?.code ?? 'unknown'}`)
        this.speech.take()
        const id = String(ev.item_id)
        this.spans.take(itemIdOf(ev), this.recorder.now())
        // The turn that cut the reply off was then thrown away: without a word from us the user
        // is left in silence, not knowing whether they were heard. Not while recording: that is humming.
        if (this.recordGate.recording()) this.interruptedAt = 0
        else if (ev.interrupted === true || Date.now() - this.interruptedAt < INTERRUPT_GRACE_MS) {
          this.interruptedAt = 0
          this.sayLocal(DIDNT_CATCH)
        }
        this.partial.delete(id)
        this.target?.unlatch()
        if (this.liveDrop) clearTimeout(this.liveDrop)
        this.liveDrop = null
        const key = this.liveKey ?? id
        this.endLive()
        postPanel('voice.heard.dropped', { itemId: key })
        break
      }
      case 'conversation.item.input_audio_transcription.completed': {
        this.interruptedAt = 0
        const id = String(ev.item_id)
        const transcript = String(ev.transcript ?? '')
        this.partial.delete(id)
        const seg: Segment = {
          ...this.speech.take(),
          peakDbfs: peakDbfs(this.live.turnAudio(), RATE),
          deliberate: this.push || !this.filterOn
        }
        // Recording commands come first: while recording every turn is dropped, navigation included.
        const span = this.spans.take(itemIdOf(ev), this.recorder.now())
        const rec = this.recordGate.onTurn(transcript, span, this.recordCmd, this.recorder.now())
        if (rec.kind !== 'pass') {
          const shown = this.liveKey ?? id
          this.endLive()
          this.onRecordAction(id, transcript, rec, shown)
          break
        }
        // Navigation is taken out before judge(), which remembers the last turn sent and any
        // continued turn: a navigation turn must leave that memory as it was.
        const nav = this.navDecision(transcript)
        if (nav) {
          const shown = this.liveKey ?? id
          this.endLive()
          void this.onNavTurn(id, transcript, nav, shown)
          break
        }
        if (this.navOnly) {
          // Nothing to navigate to: release the turn and keep listening for the one we're waiting for.
          this.endLive()
          this.replyDone(id)
          break
        }
        const verdict = this.judge(id, transcript, seg)
        const key = this.liveKey ?? id
        this.endLive()
        if (!verdict.keep) {
          orca.log(`transcript dropped: ${verdict.reason}: ${JSON.stringify(transcript.trim())}`)
          this.target?.unlatch()
          postPanel('voice.heard.dropped', { itemId: key })
          // The server holds the turn open until we answer it; left open, it would fold this
          // turn's audio into the next one.
          this.replyDone(id)
          break
        }
        // The final text replaces the live line for this turn.
        postPanel('voice.heard', { itemId: key, text: verdict.text || transcript, final: true, at: Date.now() })
        void this.onUserTurn(id, transcript, verdict, key)
        break
      }
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        this.responding = true
        if (this.navTiming) this.logNavTiming()
        // Nothing is played while recording: it would end up in the recording.
        if (ev.delta && !this.muted && !speechMuted && !this.recordGate.recording()) {
          const pcm = Buffer.from(String(ev.delta), 'base64')
          if (this.replaying()) this.endReplay()
          this.audio?.play(pcm)
        }
        break
      case 'response.done':
        this.responding = false
        this.muted = false
        if (!this.reply || this.reply.cancelled) this.status('listening')
        break
      case 'external.reply.interrupted':
        this.interruptedAt = Date.now()
        this.responding = false
        this.muted = false
        this.audio?.flush()
        if (this.reply && this.reply.itemId === ev.item_id) this.reply.stop()
        this.status('listening')
        break
      case 'external.turn.cancelled': {
        const id = String(ev.item_id)
        const prior = this.heard.get(id)
        orca.log(`turn ${id} cancelled: the user kept talking${prior ? '' : ' (not a turn we sent)'}`)
        // Only the latest turn can be continued: a late cancel for one already superseded (its
        // continuation was spotted by its text) would otherwise clip the words of the next turn.
        if (prior && this.lastSent?.itemId === id) {
          this.alreadySent = prior
          this.continues = id
        }
        if (this.reply?.itemId === id) this.reply.stop()
        break
      }
      case 'session.created':
      case 'session.updated': {
        const model = sttModelInUse(ev)
        if (!model) break
        if (ev.type === 'session.created' && this.sttSent === null) this.sttDefault = model
        if (model !== this.sttInUse) orca.log(`speech-to-text model: ${model}`)
        this.sttInUse = model
        postState()
        break
      }
      case 'error': {
        // Checked before the quiet-code filter below, so a model problem is always logged. It is not
        // retried: the server already fell back to its default (or kept the old model), and asking
        // again would only repeat the error. Picking again in the panel is the retry.
        const sttNotice = sttErrorNotice(ev.error ?? ev, this.sttSent ?? '')
        if (sttNotice) {
          orca.log(`server error: ${JSON.stringify(ev.error ?? ev)}`)
          this.sttNotice = sttNotice
          this.sttSent = null
          this.status(this.lastStatus, sttNotice)
          postState()
          break
        }
        if (ev.error?.code !== 'turn_not_waiting' && ev.error?.code !== 'input_audio_buffer_commit_empty') orca.log(`server error: ${JSON.stringify(ev.error ?? ev)}`)
        break
      }
    }
  }

  // What the panel shows must be what the chat gets. A continued turn is re-transcribed whole,
  // but only the words past what was already sent go to the chat, so show only those.
  private unsent(text: string): string {
    if (this.alreadySent === null) return text
    return dropLeadingWords(text.trim(), wordCount(this.alreadySent)) || text
  }

  private playingNow(): boolean {
    return this.diag.playing() || (this.audio?.queuedSamples() ?? 0) > 0
  }

  // Whether a finished transcript goes to the chat, and which of its words. Synchronous, so two
  // transcripts arriving together are judged in order.
  private judge(itemId: string, transcript: string, seg: Segment): Verdict {
    const full = transcript.trim()
    const now = Date.now()
    let verdict: Verdict
    if (this.alreadySent !== null) {
      // After cancelling a turn the user kept talking in, the server re-sends the whole
      // utterance, re-transcribed (so words can differ). The chat already has the first part:
      // keep only the words past it.
      const tail = dropLeadingWords(full, wordCount(this.alreadySent))
      const why = tail && this.filterOn ? phantomReason(tail, seg) : null
      verdict = why ? { keep: false, reason: `continued turn, and the rest is ${why}` } : { keep: true, text: tail, continues: this.continues }
      this.alreadySent = null
      this.continues = null
    } else {
      verdict = judgeTurn(full, seg, this.lastSent, now)
      if (verdict.keep && verdict.continues)
        orca.log(`turn ${itemId} repeats turn ${verdict.continues} and goes on (no external.turn.cancelled came): sending only the new words`)
    }
    if (verdict.keep && full) this.lastSent = { norm: normalise(full), at: now, itemId }
    return verdict
  }

  // ---------------------------------------------------------------- recording commands

  // The local sample at a server timestamp (audio_start_ms / audio_end_ms); now when there is none.
  private serverSample(ms: unknown): number {
    return typeof ms === 'number' && Number.isFinite(ms) ? this.recorder.atServerMs(ms) : this.recorder.now()
  }

  async loadRecordSettings(): Promise<void> {
    this.recordOn = (await setting('recordEnabled', false)) === true
    const parsed = parseRecordCommands(String(await setting('recordCommands', '')))
    this.recordCmds = parsed.commands
    for (const e of parsed.errors) orca.log(`recording commands: ${e}`)
    const secs = Number(await setting('recordMaxSeconds', RECORD_MAX_SECONDS_DEFAULT))
    this.recordMaxMs = (Number.isFinite(secs) && secs > 0 ? Math.min(secs, 3600) : RECORD_MAX_SECONDS_DEFAULT) * 1000
    await this.refreshRecordTarget()
  }

  // Which recording command applies where voice is aimed now: the one whose project names the target workspace (its
  // project, its id, its repo or folder name; see workspaceKeys). A workspace on a paired server isn't in this
  // desktop's workspace.list: its repo id and path come from its id, and that server's repo and project lists name it.
  private async refreshRecordTarget(): Promise<void> {
    const ws = this.target?.targetWorkspace() ?? null
    let cmd: RecordCommand | null = null
    let info: WorkspaceInfo | null = null
    if (this.recordOn && this.recordCmds.length && ws) {
      info = await this.workspaceInfo(ws, this.target?.chat.envArgs ?? [])
      if (this.target?.targetWorkspace() !== ws) return // moved on while looking; that refresh decides
      cmd = commandForWorkspace(this.recordCmds, info)
    }
    // Logged when the answer or the workspace changes, so the log says why a command does or doesn't apply.
    const key = `${this.recordOn}|${ws}|${JSON.stringify(cmd)}|${this.recordCmds.length}`
    this.recordCmd = cmd
    if (key !== this.recordKey) {
      this.recordKey = key
      const where = ws ? `${ws}, known as ${info ? workspaceKeys(info).join(' / ') : '?'}` : 'no target'
      orca.log(cmd ? `recording commands: "${cmd.startPhrase}" / "${cmd.stopPhrase}" active (${cmd.project}; ${where})` : `recording commands: none here (${this.recordOn ? `${this.recordCmds.length} configured; ${where}` : 'off'})`)
      postState()
    }
  }

  private async workspaceInfo(ws: string, envArgs: string[]): Promise<WorkspaceInfo> {
    const cached = this.workspaceInfos.get(ws)
    if (cached) return cached
    let info: WorkspaceInfo = { id: ws }
    let complete = true
    try {
      const list = (await orca.host.call('workspace.list', {})).workspaces as { id: string; path?: string; project?: string | null; projectId?: string | null }[]
      const row = list.find((w) => w.id === ws)
      if (row) info = { id: ws, path: row.path, project: row.project, projectId: row.projectId }
    } catch (err) {
      complete = false
      orca.log(`recording commands: couldn't list workspaces: ${errorText(err)}`)
    }
    const repoId = repoIdOf(ws)
    if (!info.project && repoId && envArgs.length) {
      try {
        const [repos, projects] = await Promise.all([
          orcaJson<{ repos?: { id: string; displayName?: string; path?: string }[] }>(this.cli, ['repo', 'list', ...envArgs], 10_000),
          orcaJson<{ projects?: { id: string; displayName?: string; sourceRepoIds?: string[] }[] }>(this.cli, ['project', 'list', ...envArgs], 10_000).catch(() => ({ projects: [] }))
        ])
        info.aliases = remoteAliases(repoId, repos.repos ?? [], projects.projects ?? [])
      } catch (err) {
        complete = false
        orca.log(`recording commands: couldn't read the repos on ${envArgs.join(' ')}: ${errorText(err)}`)
      }
    }
    // A failed lookup is tried again at the next refresh.
    if (complete) this.workspaceInfos.set(ws, info)
    return info
  }

  private onRecordAction(itemId: string, transcript: string, a: RecordAction, shown: string): void {
    // The server holds a turn open until it is answered; these turns get no reply.
    this.replyDone(itemId)
    this.target?.unlatch()
    const heard = transcript.trim()
    if (a.kind === 'drop') {
      orca.log(`recording: dropped (${a.why}) "${heard.slice(0, 60)}"`)
      if (a.why === 'not recording') postPanel('voice.heard', { itemId: shown, text: `${heard} → not recording`, final: true, at: Date.now() })
      else postPanel('voice.heard.dropped', { itemId: shown })
      return
    }
    if (a.kind === 'start') {
      orca.log(`recording: started for ${a.cmd.label} at sample ${a.from}`)
      // Nothing may talk over the recording: a reply being read stops (the chat keeps it), queued speech goes.
      this.reply?.stop()
      if (this.responding) this.muted = true
      this.audio?.flush()
      this.recorder.hold(a.from, this.recordMaxMs)
      this.recordNote = null
      const seq = ++this.recordSeq
      if (this.recordTimer) clearTimeout(this.recordTimer)
      this.recordTimer = setTimeout(() => {
        if (seq !== this.recordSeq || this.stopped) return
        const rec = this.recordGate.recording()
        if (!rec) return
        const end = this.recordGate.end(Math.min(this.recorder.now(), rec.from + (this.recordMaxMs * RATE) / 1000), 'max')
        if (end.kind === 'stop') void this.finishRecording(end)
      }, this.recordMaxMs)
      this.audio?.play(cueTone('start', RATE))
      postPanel('voice.heard', { itemId: shown, text: `${heard} → recording for ${a.cmd.label}`, final: true, at: Date.now() })
      this.status('recording')
      postState()
      return
    }
    if (a.kind === 'stop') {
      postPanel('voice.heard', { itemId: shown, text: `${heard} → sending to ${a.cmd.label}`, final: true, at: Date.now() })
      void this.finishRecording(a)
    }
  }

  // Cuts the recording out of the mic copy, sends it, and says how that went.
  private async finishRecording(a: RecordAction & { kind: 'stop' }): Promise<void> {
    this.recordSeq++
    if (this.recordTimer) clearTimeout(this.recordTimer)
    this.recordTimer = null
    const to = Math.min(a.to, a.from + (this.recordMaxMs * RATE) / 1000)
    const pcm = this.recorder.slice(a.from, to)
    this.recorder.release()
    const seconds = pcm.length / 2 / RATE
    orca.log(`recording: stopped (${a.why}${a.merged ? ', stop phrase merged with the turn before it' : ''}), ${seconds.toFixed(2)} s for ${a.cmd.label}`)
    if (!this.stopped) {
      this.audio?.play(cueTone('stop', RATE))
      this.status('listening')
    }
    let note: { ok: boolean; text: string }
    if (seconds * 1000 < RECORD_MIN_MS) note = { ok: false, text: `Nothing recorded for ${a.cmd.label}.` }
    else {
      if (!this.stopped) {
        this.recordNote = { ok: true, text: `Sending ${seconds.toFixed(0)} s to ${a.cmd.label}…` }
        postState()
      }
      const r = await uploadRecording(a.cmd, wav(pcm), seconds, new Date(), (url, init) => fetch(url, init))
      note = { ok: r.ok, text: r.message }
      orca.log(`recording: ${r.message}`)
    }
    if (a.why === 'max') note.text = `Reached the ${Math.round(this.recordMaxMs / 1000)} second limit. ${note.text}`
    if (!note.ok && this.stopped) void orca.host.call('notifications.show', { title: 'Voice chat', body: note.text }).catch(() => undefined)
    if (this.stopped) return
    this.recordNote = note
    postState()
    // Said once things are quiet enough; synthesised straight from the server, not kept in the phrase cache.
    void synthesize(this.server, this.voice, note.text)
      .then((pcm2) => {
        if (!this.stopped && !this.recordGate.recording()) this.audio?.play(pcm2)
      })
      .catch((err) => orca.log(`recording: couldn't say "${note.text}": ${errorText(err)}`))
  }

  recordingNow(): { label: string; stopPhrase: string; maxSeconds: number } | null {
    const rec = this.recordGate.recording()
    return rec ? { label: rec.cmd.label, stopPhrase: rec.cmd.stopPhrase, maxSeconds: Math.round(this.recordMaxMs / 1000) } : null
  }

  async loadNavSettings(): Promise<void> {
    this.navOn = await navigationOn()
    this.navWords = parseWakeWords(await setting('navWakeWords', DEFAULT_WAKE_WORDS))
    if (this.navOn) return
    // Turned off: nothing armed or open for navigation is left behind.
    this.disarmNav()
    this.navFollowUntil = 0
    if (this.commandMode) this.exitCommandMode()
    else if (this.navOnly) this.endNavOnly()
  }

  // Keeps the microphone open for one turn, then closes it if none comes.
  private listenFor(ms: number): void {
    this.clearListen()
    // Command mode keeps the microphone open until it is left.
    if (this.commandMode) return
    this.navListenTimer = setTimeout(() => this.endNavOnly(), ms)
  }

  private clearListen(): void {
    if (this.navListenTimer) clearTimeout(this.navListenTimer)
    this.navListenTimer = null
  }

  // Closes a navigation-only session once its answer has been spoken (or straight away if nothing is).
  private endNavOnly(): void {
    this.clearListen()
    const started = Date.now()
    const done = (): void => {
      if (this.stopped) return
      const waiting = this.playingNow() || Date.now() - started < NAV_SPEAK_GRACE_MS
      if (waiting && Date.now() - started < NAV_SPEAK_MAX_MS) {
        setTimeout(done, 200)
        return
      }
      this.stop('stopped')
    }
    done()
  }

  navArmedNow(): boolean {
    return this.navArmed !== null && Date.now() < this.navArmed.until
  }

  // Arms the next turn as a command: for NAV_ARM_MS in automatic turn taking, until that turn in push
  // to talk (where the turn can be as long as the person takes to send it).
  private armNav(): void {
    this.disarmNav(false)
    const until = this.push ? Infinity : Date.now() + NAV_ARM_MS
    this.navArmed = { until, timer: Number.isFinite(until) ? setTimeout(() => this.disarmNav(), NAV_ARM_MS) : null }
    this.status('navigation')
    this.paceForNav()
    postState()
  }

  private disarmNav(restore = true): void {
    if (!this.navArmed) return
    if (this.navArmed.timer) clearTimeout(this.navArmed.timer)
    this.navArmed = null
    if (restore && !this.stopped && this.lastStatus === 'navigation') this.status('listening')
    this.paceForNav()
    postState()
  }

  // The nav key. In push to talk it also starts the turn (the next press sends it).
  navPress(): string {
    if (this.push) {
      const said = this.talkPress()
      this.armNav()
      return said
    }
    this.armNav()
    return 'Navigation: say the command'
  }

  // Whether a finished transcript is a navigation turn, before the chat sees it. Logged either way,
  // so the alias list can be tuned from the log.
  private navDecision(transcript: string): GateDecision | null {
    if (!this.navOn && !this.navOnly && !this.commandMode) return null
    if (this.commandMode && exitsCommandMode(transcript, this.navWords)) {
      orca.log(`nav-gate: command mode off "${transcript.trim().slice(0, 60)}"`)
      return { nav: 'exit' }
    }
    // "Orca, start": command mode, as the key does. Never sent to the chat.
    if (!this.commandMode && this.navOn && entersCommandMode(transcript, this.navWords)) {
      orca.log(`nav-gate: command mode on "${transcript.trim().slice(0, 60)}"`)
      return { nav: 'enter' }
    }
    // Navigation on its own, or command mode: every turn is a command, so it counts as armed.
    const armed = this.navOnly || this.commandMode || this.navArmedNow()
    const followUp = !armed && Date.now() < this.navFollowUntil
    const d = detectNav(transcript, { wakeWords: this.navWords, armed, followUp })
    // An armed turn is the next one, whatever it is; an empty transcript doesn't use it up.
    if (armed && transcript.trim()) this.disarmNav()
    // So is the follow-up window: a turn for the chat ends it.
    if (transcript.trim()) this.navFollowUntil = 0
    const why = d.nav === 'arm' ? 'wake word alone' : `${d.reason}${followUp && d.nav === false ? ', follow-up window open' : ''}`
    orca.log(`nav-gate: ${d.nav ? 'nav' : 'dictation'} (${why}) "${transcript.trim().slice(0, 60)}"`)
    return d.nav === false ? null : d
  }

  // A navigation turn: navigation (src/nav/) does it, and voice says the answer. Never sent to the chat.
  private async onNavTurn(itemId: string, transcript: string, nav: GateDecision, shown: string): Promise<void> {
    const heard = transcript.trim()
    if (this.navOnly) this.clearListen()
    if (nav.nav === 'enter') {
      postPanel('voice.heard', { itemId: shown, text: `${heard} → ${COMMAND_MODE_ON}`, final: true, at: Date.now() })
      this.replyDone(itemId)
      this.disarmNav(false)
      this.enterCommandMode()
      return
    }
    if (nav.nav === 'exit') {
      postPanel('voice.heard', { itemId: shown, text: `${heard} → ${COMMAND_MODE_OFF}`, final: true, at: Date.now() })
      // The server holds the turn open until it is answered; the words are said from the local cache.
      this.replyDone(itemId)
      this.exitCommandMode()
      return
    }
    if (nav.nav === 'arm') {
      postPanel('voice.heard', { itemId: shown, text: heard, final: true, at: Date.now() })
      // After the answer is spoken: speaking would otherwise hide the Navigation status.
      this.replyDelta(itemId, 'Yes?')
      this.replyDone(itemId)
      if (this.navOnly) this.listenFor(NAV_LISTEN_MS)
      else this.armNav()
      return
    }
    this.target?.unlatch()
    postPanel('voice.heard', { itemId: shown, text: heard, final: true, at: Date.now() })
    this.status('sending')
    const seq = ++this.navSeq
    const heardAt = Date.now()
    // The end of this turn's speech; an older one (a server that sent none for this turn) is not used.
    const stopped = this.speechStoppedAt && heardAt - this.speechStoppedAt < 10_000 ? this.speechStoppedAt : heardAt
    const r = await this.sendNav(nav.utterance)
    const answered = Date.now()
    if (this.stopped) return
    this.replyDelta(itemId, r.said)
    this.replyDone(itemId)
    this.navTiming = { heard: heardAt, stopped, asked: heardAt, answered, sent: Date.now(), said: r.said }
    postPanel('voice.heard', { itemId: shown, text: `${heard} → navigation: ${r.said}`, final: true, at: Date.now() })
    if (armsNextTurn(r.outcome)) {
      // A confirm waits for a yes: the next turn is navigation with no wake word. Armed now, so a
      // yes said over the question counts, and again once the question has been spoken: the window
      // is NAV_ARM_MS from then, in the gate and in navigation's pending question.
      if (this.navOnly) this.clearListen()
      else this.armNav()
      this.whenSpoken(seq, () => {
        if (this.navOnly) this.listenFor(NAV_ARM_MS)
        else if (this.navArmed) this.armNav()
        if (r.pending) void tellSpoken(r.pending.id)
        orca.log(`nav: question spoken, yes/no window open ${NAV_ARM_MS} ms`)
      })
      return
    }
    if (!opensFollowUp(r.outcome)) {
      if (this.navOnly && !this.commandMode) this.endNavOnly()
      return
    }
    // In command mode every turn is navigation anyway: nothing to open.
    if (this.commandMode) return
    // A follow-up ("open appearance") needs no wake word or key for NAV_FOLLOW_MS after the answer is spoken.
    if (this.navOnly) this.clearListen()
    this.whenSpoken(seq, () => {
      if (this.navOnly) this.listenFor(NAV_FOLLOW_MS)
      else this.navFollowUntil = Date.now() + NAV_FOLLOW_MS
      orca.log(`nav: answer spoken, follow-up window open ${NAV_FOLLOW_MS} ms`)
    })
  }

  // Calls `then` once the answer just sent has been spoken: its audio has played (or none came within
  // NAV_SPEAK_GRACE_MS), capped at NAV_SPEAK_MAX_MS. Dropped if another navigation turn starts first.
  private whenSpoken(seq: number, then: () => void): void {
    const started = Date.now()
    let heard = false
    let quiet = 0
    const tick = (): void => {
      if (this.stopped || seq !== this.navSeq) return
      const elapsed = Date.now() - started
      if (this.playingNow() || this.responding) {
        heard = true
        quiet = 0
      } else quiet++
      // Two quiet looks in a row: a gap between chunks of one answer is not its end.
      const done = (heard && quiet >= 2) || (!heard && elapsed >= NAV_SPEAK_GRACE_MS) || elapsed >= NAV_SPEAK_MAX_MS
      if (done) then()
      else setTimeout(tick, 100)
    }
    setTimeout(tick, 100)
  }

  // One line per navigation turn: where the time went, from the end of speech to the answer's first audio.
  private logNavTiming(): void {
    const t = this.navTiming
    if (!t) return
    this.navTiming = null
    const now = Date.now()
    // An answer that was never spoken (muted, or cut off) has no timing; this audio is something else.
    if (now - t.sent > NAV_SPEAK_MAX_MS) return
    orca.log(
      `nav timing: ${now - t.stopped} ms from end of speech to spoken answer (transcript ${t.heard - t.stopped} ms, navigation ${t.answered - t.asked} ms, speech ${now - t.sent} ms) "${t.said.slice(0, 50)}"`
    )
  }

  private sendNav(utterance: string): Promise<NavAnswer> {
    return requestNav(utterance)
  }

  // `shownAs`: the id the panel's Heard line has for this turn.
  private async onUserTurn(itemId: string, transcript: string, verdict: Verdict & { keep: true }, shownAs = itemId): Promise<void> {
    const full = transcript.trim()
    if (!full || !this.target) return
    this.heard.set(itemId, full)
    let text = verdict.text
    const continues = verdict.continues
    let chat = await this.target.forTurn(itemId, continues)
    if (this.stopped) return
    if (!text) return
    this.ack(itemId, text)
    if (chat.start) {
      // The workspace had no chat: start one there now, at the first turn, not when focus arrived.
      const where = chat.start.displayName
      this.status('sending', `Starting a chat in ${where}…`)
      try {
        chat = await this.target.resolve(chat)
      } catch (err) {
        orca.log(`starting a chat in ${where} failed: ${String(err)}`)
        this.status('listening')
        this.replyDelta(itemId, `Sorry, I couldn't start a chat in ${where}.`)
        this.replyDone(itemId)
        return
      }
      if (this.stopped) return
    }
    // Steering (--now) goes to whichever chat this turn targets, if its agent is mid-turn: what was
    // said is meant now, not after the agent finishes. The pending reply here is abandoned either
    // way, since the user spoke again.
    const tracked = this.reply !== null && !this.reply.cancelled && this.reply.chat.sessionId === chat.sessionId
    const busy = (await steerWhenBusy()) && (tracked || (await chatWorking(this.cli, chat)))
    if (this.stopped) return
    this.reply?.stop()
    this.status('sending')
    text = withVoiceNote(text, chat.sessionId, this.noted, VOICE_NOTE)
    try {
      await orcaJson(this.cli, [
        'agent',
        'send',
        '--id',
        chat.sessionId,
        '--text',
        text,
        ...(busy ? ['--now'] : []),
        ...chat.envArgs
      ])
    } catch (err) {
      orca.log(`send failed: ${String(err)}`)
      this.replyDelta(itemId, "Sorry, I couldn't send that to the chat.")
      this.replyDone(itemId)
      return
    }
    if (this.stopped) return
    postPanel('voice.heard.sent', { itemId: shownAs, chatId: chat.sessionId, chat: chat.title, workspace: chat.workspace ?? '' })
    this.status('thinking')
    const tracker = new ReplyTracker(this, itemId, text, chat)
    this.reply = tracker
    tracker.start()
  }
}

// A server event's item id, when it names one.
function itemIdOf(ev: Record<string, any>): string | undefined {
  return typeof ev.item_id === 'string' && ev.item_id ? ev.item_id : undefined
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

export function dropLeadingWords(text: string, n: number): string {
  return text.split(/\s+/).filter(Boolean).slice(n).join(' ').trim()
}

export function transcriptionsUrl(realtime: string): string {
  const u = new URL(realtime)
  u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'
  u.pathname = '/v1/audio/transcriptions'
  u.search = ''
  return u.toString()
}

// Mic audio for the live transcript: a short pre-roll (VAD reports speech a little after it
// starts), then everything until the turn ends; capped so a long turn can't grow without bound.
class LiveAudio {
  private pre: Buffer[] = []
  private preBytes = 0
  private turn: Buffer[] | null = null
  private turnBytes = 0
  private static readonly PRE = RATE * 2 * 0.8
  private static readonly MAX = RATE * 2 * 45

  add(chunk: Buffer): void {
    if (this.turn) {
      if (this.turnBytes < LiveAudio.MAX) {
        this.turn.push(chunk)
        this.turnBytes += chunk.length
      }
      return
    }
    this.pre.push(chunk)
    this.preBytes += chunk.length
    while (this.preBytes > LiveAudio.PRE && this.pre.length > 1) this.preBytes -= this.pre.shift()!.length
  }

  startTurn(): void {
    this.turn = [...this.pre]
    this.turnBytes = this.preBytes
  }

  endTurn(): void {
    this.turn = null
    this.turnBytes = 0
  }

  turnAudio(): Buffer {
    return this.turn ? Buffer.concat(this.turn) : Buffer.alloc(0)
  }
}

export function wav(pcm: Buffer, rate = RATE): Buffer {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + pcm.length, 4)
  h.write('WAVE', 8)
  h.write('fmt ', 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

export function speechUrl(realtime: string): string {
  const u = new URL(realtime)
  u.protocol = u.protocol === 'ws:' ? 'http:' : 'https:'
  u.pathname = '/v1/audio/speech'
  u.search = ''
  return u.toString()
}
