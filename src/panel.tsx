// Pick the voice: first the TTS model (the server's backend), then a voice it offers.
import { Box, Button, Callout, Collapsible, Progress, Row, Select, Separator, Switch, Text, atom, h, plugin, read, set, settings, type PanelContext } from 'orca'
import { SETUP_MESSAGE } from './server'
import type { BackendInfo, Device, SpeakerPurpose, SpeakerResult, SpeakerState, SttModel, VoiceInfo, VoiceState } from './protocol'
import { ENROL_SENTENCES, qualityLine } from './speaker'
import { pickerValue } from './device-picker'
import { activeServer, parseServerList, type ServerEntry } from './servers'
import { navOn, navSection, navSetup } from './panel-nav'

const voices = atom<VoiceInfo[]>([])
const backendInfo = atom<BackendInfo[]>([])
const push = atom(false)
const patience = atom('patient')
const current = atom('')
const backend = atom('')
const error = atom('')
const on = atom(false)
const chat = atom('')
const workspace = atom('')
const aec = atom(false)
const pinned = atom(false)
const notice = atom('')
const canReplay = atom(false)
const micInUse = atom('')
const speakerInUse = atom('')
const inputs = atom<Device[]>([])
const outputs = atom<Device[]>([])
const deviceMatch = atom('')
const outputMatch = atom('')
const replaying = atom(false)
const navArmed = atom(false)
const commandMode = atom(false)
const recording = atom<VoiceState['recording']>(null)
const recordCommand = atom<VoiceState['recordCommand']>(null)
const recordNote = atom<VoiceState['recordNote']>(null)
const sttModels = atom<SttModel[]>([])
const sttDefault = atom('')
const sttCurrent = atom('')
const sttInUse = atom('')
const sttNotice = atom('')
const sttError = atom('')
// Speaker verification: what the server offers and the stored profile (see speakerSection).
const speaker = atom<SpeakerState>({
  available: false,
  minEnrolSeconds: 20,
  enrolSeconds: 30,
  testSeconds: 3,
  profileId: '',
  saved: false,
  filterOn: false,
  recording: null
})
const speakerProgress = atom<{ purpose: SpeakerPurpose; elapsed: number; total: number } | null>(null)
const enrolResult = atom<SpeakerResult | null>(null)
const testResult = atom<SpeakerResult | null>(null)
const speakerMsg = atom('')
const speakerChecking = atom(false)
// Shown briefly each time the server drops someone else's speech.
const ignored = atom(false)
type Heard = { itemId: string; text: string; final: boolean; at: number; sentTo?: { chatId: string; chat: string; workspace?: string } }
// Only the turn in progress, or the last one: the chat already keeps the history.
const heard = atom<Heard | null>(null)
const lastFinal = atom<Heard | null>(null)
const speaking = atom(false)
// The saved serverUrl ('' until the user sets one) and what they have typed but not saved yet.
const serverUrl = atom('')
const serverResult = atom<{ ok: boolean; message: string } | null>(null)
const startError = atom('')
// The settings section: closed by default, so the panel shows what's in use day to day.
const settingsOpen = atom(false)
const serverList = atom<ServerEntry[]>([])
const voiceOpen = atom(false)
const audioOpen = atom(false)
const serverOpen = atom(false)
const ackOn = atom(true)
const echoSetting = atom(true)

// Labels for the backends this server has; an unknown one shows its own name.
const BACKEND_LABELS: Record<string, string> = {
  omnivoice: 'OmniVoice (clones)',
  breeze: 'Breeze TTS 2 (4-bit)',
  breeze16: 'Breeze TTS 2 (bf16)',
  kokoro: 'Kokoro',
  voxcpm: 'VoxCPM',
  voxcpm2: 'VoxCPM2'
}

const backendOf = (id: string): string => id.split('|')[0] ?? ''

// A reload for a server the user has since moved off must not land on top of the newer one's list.
let loads = 0

async function load(): Promise<void> {
  const mine = ++loads
  const r = await plugin.request('voices.list', {})
  if (mine !== loads) return
  set(voices, r.voices)
  set(backendInfo, r.backends ?? [])
  set(current, r.current)
  set(backend, backendOf(r.current))
  set(error, r.error ?? '')
}

let sttLoads = 0

async function loadStt(): Promise<void> {
  const mine = ++sttLoads
  const r = await plugin.request('stt.list', {})
  if (mine !== sttLoads) return
  set(sttModels, r.models)
  set(sttDefault, r.default)
  set(sttCurrent, r.current)
  set(sttError, r.error ?? '')
}

// Both pickers list what the server offers, so both go stale when the server changes.
function reloadLists(): void {
  void load().catch((e: unknown) => set(error, e instanceof Error ? e.message : String(e)))
  void loadStt().catch((e: unknown) => set(sttError, e instanceof Error ? e.message : String(e)))
}

function applyState(s: VoiceState): void {
  // What was said belongs to the chat it went to: once voice targets another chat, clear it.
  // A turn still in flight (not yet sent) stays; it goes where it began, wherever focus is.
  const h = read(heard)
  if (s.chatId && h?.sentTo && h.sentTo.chatId !== s.chatId) {
    set(heard, null)
    set(lastFinal, null)
  }
  set(on, s.on)
  set(chat, s.chat)
  set(workspace, s.workspace ?? '')
  set(aec, s.aec ?? false)
  set(notice, s.notice ?? '')
  set(canReplay, s.canReplay ?? false)
  set(micInUse, s.mic ?? '')
  set(speakerInUse, s.speaker ?? '')
  set(replaying, s.replaying ?? false)
  set(navArmed, s.navArmed ?? false)
  set(commandMode, s.commandMode ?? false)
  set(recording, s.recording ?? null)
  set(recordCommand, s.recordCommand ?? null)
  set(recordNote, s.recordNote ?? null)
  set(sttInUse, s.stt ?? '')
  set(sttNotice, s.sttNotice ?? '')
  if (s.mode) set(pinned, s.mode === 'pinned')
}

async function choose(id: string): Promise<void> {
  set(current, id)
  await settings.set('voice', id)
  await plugin.request('voice.apply', { voice: id })
}

// The Select rejects an empty option value, so "the server's default" travels as this.
const STT_DEFAULT = '__server_default__'

async function chooseStt(picked: string): Promise<void> {
  const id = picked === STT_DEFAULT ? '' : picked
  set(sttCurrent, id)
  await settings.set('sttModel', id)
  await plugin.request('stt.apply', { model: id })
}

async function loadSpeaker(refresh = false): Promise<void> {
  set(speaker, await plugin.request('speaker.state', refresh ? { refresh: true } : {}))
}

let ignoredTimer: ReturnType<typeof setTimeout> | null = null
const IGNORED_MS = 2500

async function record(purpose: SpeakerPurpose): Promise<void> {
  const result = purpose === 'enrol' ? enrolResult : testResult
  set(result, null)
  set(speakerMsg, '')
  set(speakerProgress, { purpose, elapsed: 0, total: (purpose === 'enrol' ? read(speaker).enrolSeconds : read(speaker).testSeconds) * 1000 })
  const r = await plugin.request('speaker.record', { purpose })
  if (!r.ok) {
    set(speakerProgress, null)
    set(result, { purpose, ok: false, error: r.message })
  }
}

async function removeProfile(): Promise<void> {
  const r = await plugin.request('speaker.delete', {})
  set(speakerMsg, r.message)
  set(enrolResult, null)
  set(testResult, null)
  await loadSpeaker()
}

function applyServerUrl(v: unknown): void {
  set(serverUrl, typeof v === 'string' ? v : '')
}

// The server in use: the one picked, while it's in the list, else the first listed.
const active = () => activeServer(read(serverUrl), read(serverList))

async function pickServer(url: string): Promise<void> {
  set(serverUrl, url)
  await settings.set('serverUrl', url)
  await testServer()
}

async function testServer(): Promise<void> {
  set(serverResult, { ok: true, message: 'Testing…' })
  try {
    set(serverResult, await plugin.request('server.test', {}))
  } catch (e) {
    set(serverResult, { ok: false, message: e instanceof Error ? e.message : String(e) })
  }
}

// The Select rejects an empty option value, so "nothing set" travels as this.
const NONE = '__none__'

function loadDevices(): void {
  void plugin
    .request('devices.list', {})
    .then((d) => (set(inputs, d.inputs), set(outputs, d.outputs)))
    .catch(() => undefined)
}

function deviceOptions(list: Device[], setting: string, none: string) {
  const v = pickerValue(setting, list)
  return [
    { value: NONE, label: none },
    ...(v.custom ? [{ value: v.value, label: `Name containing "${v.value}"` }] : []),
    ...list.map((d) => ({ value: d.name, label: d.description }))
  ]
}

export function setup(ctx: PanelContext): void {
  loadDevices()
  navSetup(ctx)
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  const bool = (v: unknown) => v !== false
  const applyServers = (v: unknown) => set(serverList, parseServerList(str(v)))
  void settings.get('servers').then(applyServers)
  void settings.get('acknowledge').then((v) => set(ackOn, bool(v)))
  void settings.get('echoCancellation').then((v) => set(echoSetting, bool(v)))
  void settings.get('deviceMatch').then((v) => set(deviceMatch, str(v)))
  void settings.get('outputMatch').then((v) => set(outputMatch, str(v)))
  ctx.subscriptions.push(settings.onDidChange(({ key }) => {
    if (key === 'servers') void settings.get('servers').then(applyServers)
    if (key === 'acknowledge') void settings.get('acknowledge').then((v) => set(ackOn, bool(v)))
    if (key === 'echoCancellation') void settings.get('echoCancellation').then((v) => set(echoSetting, bool(v)))
    if (key === 'deviceMatch') void settings.get('deviceMatch').then((v) => set(deviceMatch, str(v)))
    if (key === 'outputMatch') void settings.get('outputMatch').then((v) => set(outputMatch, str(v)))
  }))
  void settings.get('serverUrl').then(applyServerUrl)
  void settings.get('turnTaking').then((v) => set(push, v === 'push'))
  void settings.get('patience').then((v) => set(patience, typeof v === 'string' ? v : 'patient'))
  ctx.subscriptions.push(settings.onDidChange(({ key }) => {
    if (key === 'turnTaking') void settings.get('turnTaking').then((v) => set(push, v === 'push'))
    if (key === 'patience') void settings.get('patience').then((v) => set(patience, typeof v === 'string' ? v : 'patient'))
  }))
  reloadLists()
  ctx.subscriptions.push(settings.onDidChange(({ key }) => {
    if (key === 'serverUrl') {
      reloadLists()
      void settings.get('serverUrl').then(applyServerUrl)
    }
    // Changed from Settings rather than the picker.
    if (key === 'sttModel') void settings.get('sttModel').then((v) => set(sttCurrent, typeof v === 'string' ? v : ''))
  }))
  void settings.get('targetMode').then((v) => set(pinned, v === 'pinned'))
  ctx.subscriptions.push(settings.onDidChange(({ key }) => {
    if (key === 'targetMode') void settings.get('targetMode').then((v) => set(pinned, v === 'pinned'))
  }))
  void plugin.request('voice.state', {}).then(applyState)
  void loadSpeaker(true).catch(() => undefined)
  ctx.subscriptions.push(
    settings.onDidChange(({ key }) => {
      if (key === 'serverUrl' || key === 'speakerFilter' || key === 'speakerProfileId') void loadSpeaker().catch(() => undefined)
    })
  )
  ctx.subscriptions.push(plugin.on('speaker.progress', (p) => set(speakerProgress, p)))
  ctx.subscriptions.push(
    plugin.on('speaker.result', (r) => {
      set(speakerProgress, null)
      set(r.purpose === 'enrol' ? enrolResult : testResult, r)
      void loadSpeaker().catch(() => undefined)
    })
  )
  ctx.subscriptions.push(
    plugin.on('speaker.rejected', () => {
      set(ignored, true)
      if (ignoredTimer) clearTimeout(ignoredTimer)
      ignoredTimer = setTimeout(() => set(ignored, false), IGNORED_MS)
    })
  )
  ctx.subscriptions.push(plugin.on('voice.state', applyState))
  ctx.subscriptions.push(plugin.on('voice.hearing', (h) => set(speaking, h.speaking)))
  ctx.subscriptions.push(
    plugin.on('voice.heard.dropped', (d) => {
      if (read(heard)?.itemId === d.itemId) set(heard, read(lastFinal))
    })
  )
  ctx.subscriptions.push(
    plugin.on('voice.heard.sent', (e) => {
      const tag = (x: Heard | null) =>
        x && x.itemId === e.itemId ? { ...x, sentTo: { chatId: e.chatId, chat: e.chat, workspace: e.workspace } } : x
      set(heard, tag(read(heard)))
      set(lastFinal, tag(read(lastFinal)))
    })
  )
  ctx.subscriptions.push(
    plugin.on('voice.heard', (h) =>
      (set(heard, h), h.final ? set(lastFinal, h) : undefined)
    )
  )
}

const PACE: Record<string, string> = { snappy: 'Snappy', normal: 'Normal', patient: 'Patient' }

// A take's progress bar, while that take is recording.
function progressLine(purpose: SpeakerPurpose) {
  const p = read(speakerProgress)
  if (!p || p.purpose !== purpose) return null
  const pct = Math.min(100, (p.elapsed / p.total) * 100)
  return (
    <Box direction="column" gap="xs">
      <Progress label={purpose === 'enrol' ? 'Recording your voice' : 'Listening'} value={pct} />
      <Text muted size="xs">{`${Math.floor(p.elapsed / 1000)} of ${Math.round(p.total / 1000)} s`}</Text>
    </Box>
  )
}

function enrolLine() {
  const r = read(enrolResult)
  if (!r) return null
  if (!r.ok) return <Text tone="danger" size="sm">{r.error}</Text>
  if (r.purpose !== 'enrol') return null
  return (
    <Box direction="column" gap="xs">
      <Text tone={r.quality === 'good' ? 'success' : 'warning'} size="sm">{qualityLine(r.quality)}</Text>
      {r.message ? <Text muted size="xs">{r.message}</Text> : null}
    </Box>
  )
}

// The light: green on a match, red otherwise, with the score and the cut-off it was judged against.
function testLine() {
  const r = read(testResult)
  if (!r) return null
  if (!r.ok) return <Text tone="danger" size="sm">{r.error}</Text>
  if (r.purpose !== 'test') return null
  const cut = r.threshold === null ? '' : ` (cut-off ${r.threshold.toFixed(2)})`
  return (
    <Row gap="sm">
      <Text tone={r.match ? 'success' : 'danger'} size="md">●</Text>
      <Text weight="semibold">{r.match ? 'Match' : 'No match'}</Text>
      <Text muted size="sm">{`score ${r.score.toFixed(2)}${cut}`}</Text>
    </Row>
  )
}

// "Only respond to my voice", in the Voice settings: the switch, recording a voice profile, and a test.
// A server that doesn't offer speaker verification gets the switch greyed out and a line saying why.
async function checkSpeakerAgain(): Promise<void> {
  set(speakerChecking, true)
  try {
    await loadSpeaker(true)
  } finally {
    set(speakerChecking, false)
  }
}

function speakerSection() {
  const s = read(speaker)
  if (!s.available) {
    return (
      <Box direction="column" gap="xs">
        <Switch label="Only respond to my voice" checked={false} disabled onChange={() => undefined} />
        <Text muted size="xs">
          This voice server doesn't offer speaker verification, so it can't tell your voice from others yet.
        </Text>
        <Row gap="sm">
          <Button size="sm" variant="outline" disabled={read(speakerChecking)} onPress={() => void checkSpeakerAgain()}>
            {read(speakerChecking) ? 'Checking…' : 'Check again'}
          </Button>
        </Row>
      </Box>
    )
  }
  const busy = read(speakerProgress) !== null || s.recording !== null
  const recordingEnrol = read(speakerProgress)?.purpose === 'enrol'
  const hadResult = read(testResult) !== null
  return (
    <Box direction="column" gap="md">
      <Box direction="column" gap="xs">
        <Switch
          label="Only respond to my voice"
          checked={s.filterOn}
          disabled={!s.saved}
          onChange={(v) => void settings.set('speakerFilter', v)}
        />
        <Text muted size="xs">
          {s.saved
            ? "Other people's speech is not transcribed or sent to the chat, and doesn't interrupt a reply."
            : 'Record your voice first (below), then turn this on.'}
        </Text>
        {read(ignored) ? <Text tone="warning" size="sm">Ignored someone else</Text> : null}
      </Box>
      {s.saved ? (
        <Text muted size="sm">Your voice is saved on the server. Record again to replace it.</Text>
      ) : (
        <Box direction="column" gap="xs">
          {s.profileId ? <Text tone="warning" size="sm">The server no longer has your voice profile. Record it again.</Text> : null}
          <Text size="sm">{`Press Record my voice, then read these aloud at your normal pace for about ${s.enrolSeconds} seconds (at least ${s.minEnrolSeconds}):`}</Text>
          <Box direction="column" gap="xs">
            {ENROL_SENTENCES.map((line) => (
              <Text key={line} muted size="sm">{line}</Text>
            ))}
          </Box>
          <Text muted size="xs">Read them again, or anything else, until the bar fills.</Text>
        </Box>
      )}
      <Row gap="sm" wrap>
        <Button icon="activity" tone="accent" disabled={busy} onPress={() => void record('enrol')}>
          {s.saved ? 'Record again' : 'Record my voice'}
        </Button>
        {recordingEnrol ? (
          <Button variant="outline" icon="stop" onPress={() => plugin.request('speaker.stop', {})}>
            Stop
          </Button>
        ) : null}
        <Button variant="outline" disabled={!s.saved || busy} onPress={() => void record('test')}>
          {hadResult ? 'Test again' : 'Test my voice'}
        </Button>
        {s.saved ? (
          <Button variant="ghost" tone="danger" disabled={busy} onPress={() => void removeProfile()}>
            Delete voice profile
          </Button>
        ) : null}
      </Row>
      {progressLine('enrol')}
      {enrolLine()}
      {progressLine('test')}
      {testLine()}
      {read(speakerMsg) ? <Text muted size="xs">{read(speakerMsg)}</Text> : null}
    </Box>
  )
}

// The one-line summaries under each closed section, so it needn't be opened to see what's set.
function voiceSummary(): string {
  const v = read(voices).find((x) => x.id === read(current))
  const voice = v ? v.description || v.id.split('|')[1] || v.id : ''
  const mine = read(speaker).available && read(speaker).saved && read(speaker).filterOn ? 'only my voice' : ''
  return [voice, PACE[read(patience)] ?? read(patience), read(push) ? 'push to talk' : '', mine].filter(Boolean).join(' · ')
}

function audioSummary(): string {
  const cancel = read(on) ? (read(aec) ? 'echo cancelling on' : 'echo cancelling off') : read(echoSetting) ? 'echo cancelling on' : 'echo cancelling off'
  if (read(on) && read(micInUse)) return `${read(micInUse)} → ${read(speakerInUse)} · ${cancel}`
  return cancel
}

// The speech-to-text picker. The server's default model is one entry, marked as the default,
// not a separate "Server default (id)" entry beside it: picking it follows whatever the server's
// default is (nothing is sent), picking any other asks for that model.
function sttOptions() {
  const models = read(sttModels)
  const def = read(sttDefault)
  const opts = models.map((m) => ({
    value: m.id === def ? STT_DEFAULT : m.id,
    label: `${m.description || m.id}${m.id === def ? ' (server default)' : ''}${m.available ? '' : ' (unavailable)'}`,
    disabled: !m.available && m.id !== def
  }))
  return models.some((m) => m.id === def) ? opts : [{ value: STT_DEFAULT, label: def ? `Server default (${def})` : 'Server default' }, ...opts]
}

function serverSummary(): string {
  const url = active()
  const named = read(serverList).find((e) => e.url === url)
  if (named) return named.name
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

const result = () =>
  read(serverResult) ? <Text tone={read(serverResult)!.ok ? 'success' : 'danger'} size="sm">{read(serverResult)!.message}</Text> : null

export default function Panel() {
  const all = read(voices)
  const infos = read(backendInfo)
  // The server's list of models (names, availability) when it has one; else derived from voices.
  const backends = infos.length ? infos.filter((x) => x.available).map((x) => x.id) : [...new Set(all.map((v) => v.backend))]
  const nameOf = (id: string) => infos.find((x) => x.id === id)?.name ?? BACKEND_LABELS[id] ?? id
  const b = read(backend)
  const inBackend = all.filter((v) => v.backend === b)
  const cur = read(current)
  const isOn = read(on)
  const configured = !!active()
  return (
    <Box direction="column" gap="md" padding="md">
      {/* Who voice talks to, and the controls. */}
      <Box direction="column" gap="sm">
        {isOn ? (
          <Box direction="column" gap="xs">
            <Text muted size="xs">{read(workspace) ? `Talking to a chat in ${read(workspace)}` : 'Talking to'}</Text>
            <Text weight="semibold">{read(chat)}</Text>
          </Box>
        ) : null}
        {isOn && read(notice) ? <Callout tone="warning">{read(notice)}</Callout> : null}
        {read(navOn) && isOn && read(navArmed) ? <Text size="sm">Navigation: the next turn is a command, not for the chat.</Text> : null}
        {read(navOn) && read(commandMode) ? <Text size="sm">Command mode: every turn is navigation. Press the command-mode key again or say “Orca, stop” to leave.</Text> : null}
        {isOn && read(sttNotice) ? <Callout tone="warning">{read(sttNotice)}</Callout> : null}
        {isOn && read(recording) ? (
          <Callout tone="danger">{`Recording… for ${read(recording)!.label}. Say “${read(recording)!.stopPhrase}” to send it (stops by itself after ${read(recording)!.maxSeconds} s).`}</Callout>
        ) : null}
        {isOn && !read(recording) && read(recordCommand) ? (
          <Text muted size="xs">{`Say “${read(recordCommand)!.startPhrase}” to record for ${read(recordCommand)!.label}.`}</Text>
        ) : null}
        {isOn && !read(recording) && read(recordNote) ? (
          <Text size="sm" tone={read(recordNote)!.ok ? 'success' : 'danger'}>
            {read(recordNote)!.text}
          </Text>
        ) : null}
        <Row gap="sm" wrap>
          <Button
            icon={isOn ? 'stop' : 'play'}
            tone={isOn ? 'danger' : 'accent'}
            onPress={async () => {
              const starting = !read(on)
              const r = await plugin.request('voice.toggle', {})
              set(on, r.on)
              // Only a start that failed has something to say; stopping answers "Voice off".
              set(startError, starting && !r.on ? r.message : '')
            }}
          >
            {isOn ? 'Stop' : 'Start in this workspace'}
          </Button>
          {read(push) && isOn ? (
            <Button icon="activity" onPress={() => plugin.request('voice.talk', {})}>
              {read(speaking) ? 'Send' : 'Talk'}
            </Button>
          ) : null}
          {isOn && read(canReplay) ? (
            <Button variant="outline" icon={read(replaying) ? 'stop' : 'play'} onPress={() => plugin.request('voice.replay', {})}>
              {read(replaying) ? 'Stop replay' : 'Replay last reply'}
            </Button>
          ) : null}
        </Row>
        {read(startError) && configured ? <Text tone="danger" size="sm">{read(startError)}</Text> : null}
        <Switch
          label={
            read(pinned)
              ? isOn ? `Pinned to ${read(chat)}` : 'Pinned to the chat voice starts in'
              : isOn ? `Pin to ${read(chat)} (now follows focus)` : 'Pin (now follows the focused workspace)'
          }
          checked={read(pinned)}
          onChange={(v) => (set(pinned, v), void settings.set('targetMode', v ? 'pinned' : 'follow'))}
        />
        <Text muted size="xs">
          {read(push) ? 'Ctrl+Shift+Space: talk, then again to send · Ctrl+Alt+V: voice off' : 'Ctrl+Shift+Space: voice on/off'}
        </Text>
      </Box>

      {!configured ? <Callout tone="danger">{SETUP_MESSAGE}</Callout> : null}
      {read(error) ? <Text tone="danger" size="sm">{read(error)}</Text> : null}

      {/* Settings: the same ones as Orca's plugin settings, here because they change mid-conversation
          or need a live list. Applied straight away. */}
      <Collapsible title="Settings" open={read(settingsOpen)} onChange={(v) => set(settingsOpen, v)}>
        <Box direction="column" gap="xs">
            <Collapsible title="Voice" description={voiceSummary()} open={read(voiceOpen)} onChange={(v) => set(voiceOpen, v)}>
              <Box direction="column" gap="md">
                {configured ? (
                  <>
                    <Select
                      label="Voice model"
                      value={b}
                      placeholder="Loading…"
                      options={backends.map((x) => ({ value: x, label: nameOf(x) }))}
                      onChange={(x) => {
                        set(backend, x)
                        const preferred = infos.find((i) => i.id === x)?.default_voice
                        const first = all.find((v) => v.id === preferred) ?? all.find((v) => v.backend === x)
                        if (first && backendOf(cur) !== x) void choose(first.id)
                      }}
                    />
                    <Select
                      label="Voice"
                      value={backendOf(cur) === b ? cur : ''}
                      placeholder="Pick a voice"
                      options={inBackend.map((v) => ({ value: v.id, label: v.description || v.id.split('|')[1] || v.id }))}
                      onChange={(id) => void choose(id)}
                    />
                    <Select
                      label="Speech-to-text model"
                      value={read(sttCurrent) || STT_DEFAULT}
                      options={sttOptions()}
                      onChange={(id) => void chooseStt(id)}
                    />
                    {isOn && read(sttInUse) ? <Text muted size="xs">{`In use: ${read(sttInUse)}`}</Text> : null}
                    {read(sttError) ? <Text muted size="xs">{read(sttError)}</Text> : null}
                  </>
                ) : null}
                <Select
                  label="Patience"
                  value={read(patience)}
                  options={[
                    { value: 'snappy', label: 'Snappy: answers fast, may cut you off' },
                    { value: 'normal', label: 'Normal' },
                    { value: 'patient', label: 'Patient: waits through pauses' }
                  ]}
                  onChange={(v) => (set(patience, v), void settings.set('patience', v))}
                />
                <Switch
                  label="Push to talk (Ctrl+Shift+Space)"
                  checked={read(push)}
                  onChange={(v) => (set(push, v), void settings.set('turnTaking', v ? 'push' : 'auto'))}
                />
                <Switch
                  label={'Acknowledge when you finish ("On it")'}
                  checked={read(ackOn)}
                  onChange={(v) => (set(ackOn, v), void settings.set('acknowledge', v))}
                />
                {configured ? (
                  <>
                    <Separator />
                    {speakerSection()}
                  </>
                ) : null}
              </Box>
            </Collapsible>

            <Collapsible title="Audio" description={audioSummary()} open={read(audioOpen)} onChange={(v) => set(audioOpen, v)}>
              <Box direction="column" gap="md">
                {read(inputs).length || read(outputs).length ? (
                  <>
                    <Select
                      label="Microphone"
                      value={pickerValue(read(deviceMatch), read(inputs)).value || NONE}
                      options={deviceOptions(read(inputs), read(deviceMatch), 'System default')}
                      onChange={(v) => {
                        const val = v === NONE ? '' : v
                        set(deviceMatch, val)
                        void settings.set('deviceMatch', val)
                      }}
                    />
                    <Select
                      label="Speaker"
                      value={pickerValue(read(outputMatch), read(outputs)).value || NONE}
                      options={deviceOptions(read(outputs), read(outputMatch), 'Same device as the mic, else system default')}
                      onChange={(v) => {
                        const val = v === NONE ? '' : v
                        set(outputMatch, val)
                        void settings.set('outputMatch', val)
                      }}
                    />
                    <Box direction="row">
                      <Button size="sm" variant="ghost" icon="refresh" onPress={() => loadDevices()}>
                        Refresh devices
                      </Button>
                    </Box>
                  </>
                ) : (
                  <Text muted size="sm">Pick the mic and speaker in the plugin settings (Audio device, Output device).</Text>
                )}
                <Switch
                  label="Echo cancellation (for speakers; not needed with a headset)"
                  checked={read(echoSetting)}
                  onChange={(v) => (set(echoSetting, v), void settings.set('echoCancellation', v))}
                />
              </Box>
            </Collapsible>

            {configured ? (
              <Collapsible title="Server" description={serverSummary()} open={read(serverOpen)} onChange={(v) => set(serverOpen, v)}>
                <Box direction="column" gap="sm">
                  {read(serverList).length ? (
                    <Select
                      label="Server"
                      value={active()}
                      options={read(serverList).map((e) => ({ value: e.url, label: e.name }))}
                      onChange={(url) => void pickServer(url)}
                    />
                  ) : (
                    <Text size="sm">{`Using ${serverSummary()}. List servers in the plugin settings (Voice servers) to pick between them here.`}</Text>
                  )}
                  <Row gap="sm">
                    <Button size="sm" onPress={() => testServer()}>
                      Test
                    </Button>
                  </Row>
                  <Text muted size="xs">Servers are listed in the plugin settings (Voice servers).</Text>
                  {result()}
                </Box>
              </Collapsible>
            ) : null}
        </Box>
      </Collapsible>

      {/* Navigation (experimental): nothing of it shows while its setting is off (panel-nav.tsx). */}
      {navSection()}

      {/* Last: it grows with what's said, and mustn't push the controls around. */}
      <Separator />
      <Box direction="column" gap="xs">
        <Text weight="semibold" size="sm">{read(speaking) ? 'Hearing you…' : 'Heard'}</Text>
        {read(heard) ? (
          <Box direction="column" gap="xs">
            <Box padding="sm" border radius="sm" background={read(heard)?.final === false ? 'muted' : 'none'}>
              <Text>{read(heard)!.text || '…'}</Text>
            </Box>
          </Box>
        ) : (
          <Text muted size="sm">What you say shows here as you say it.</Text>
        )}
      </Box>
    </Box>
  )
}
