// Pick the voice: first the TTS model (the server's backend), then a voice it offers.
import { Box, Button, Collapsible, Input, Select, Switch, Text, atom, h, plugin, read, set, settings, type PanelContext } from 'orca'
import { parseServerUrl } from './server'
import type { BackendInfo, Device, SttModel, VoiceInfo, VoiceState } from './protocol'
import { pickerValue } from './device-picker'

const voices = atom<VoiceInfo[]>([])
const backendInfo = atom<BackendInfo[]>([])
const push = atom(false)
const patience = atom('patient')
const current = atom('')
const backend = atom('')
const error = atom('')
const on = atom(false)
const chat = atom('')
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
const sttModels = atom<SttModel[]>([])
const sttDefault = atom('')
const sttCurrent = atom('')
const sttInUse = atom('')
const sttNotice = atom('')
const sttError = atom('')
type Heard = { itemId: string; text: string; final: boolean; at: number }
// Only the turn in progress, or the last one: the chat already keeps the history.
const heard = atom<Heard | null>(null)
const lastFinal = atom<Heard | null>(null)
const speaking = atom(false)
// The saved serverUrl ('' until the user sets one) and what they have typed but not saved yet.
const serverUrl = atom('')
const serverDraft = atom('')
const serverResult = atom<{ ok: boolean; message: string } | null>(null)
const startError = atom('')
// The settings section: closed by default, so the panel shows what's in use day to day.
const settingsOpen = atom(false)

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
  set(on, s.on)
  set(chat, s.chat)
  set(aec, s.aec ?? false)
  set(notice, s.notice ?? '')
  set(canReplay, s.canReplay ?? false)
  set(micInUse, s.mic ?? '')
  set(speakerInUse, s.speaker ?? '')
  set(replaying, s.replaying ?? false)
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

function applyServerUrl(v: unknown): void {
  const url = typeof v === 'string' ? v : ''
  set(serverUrl, url)
  set(serverDraft, url)
}

// Saves what was typed (if it is a usable URL), then tests the saved server.
async function testServer(save: boolean): Promise<void> {
  if (save) {
    const parsed = parseServerUrl(read(serverDraft))
    if ('error' in parsed) return set(serverResult, { ok: false, message: parsed.error })
    set(serverUrl, parsed.url)
    await settings.set('serverUrl', parsed.url)
  }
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
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  void settings.get('deviceMatch').then((v) => set(deviceMatch, str(v)))
  void settings.get('outputMatch').then((v) => set(outputMatch, str(v)))
  ctx.subscriptions.push(settings.onDidChange(({ key }) => {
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
  ctx.subscriptions.push(plugin.on('voice.state', applyState))
  ctx.subscriptions.push(plugin.on('voice.hearing', (h) => set(speaking, h.speaking)))
  ctx.subscriptions.push(
    plugin.on('voice.heard.dropped', (d) => {
      if (read(heard)?.itemId === d.itemId) set(heard, read(lastFinal))
    })
  )
  ctx.subscriptions.push(
    plugin.on('voice.heard', (h) =>
      (set(heard, h), h.final ? set(lastFinal, h) : undefined)
    )
  )
}

// One line under the closed section's title: what is set, without opening it.
function settingsSummary(): string {
  const v = read(voices).find((x) => x.id === read(current))
  const voice = v ? v.description || v.id.split('|')[1] || v.id : ''
  const pace = { snappy: 'Snappy', normal: 'Normal', patient: 'Patient' }[read(patience)] ?? read(patience)
  return [voice, pace, read(push) ? 'push to talk' : ''].filter(Boolean).join(' · ')
}

export default function Panel() {
  const all = read(voices)
  const infos = read(backendInfo)
  // The server's list of models (names, availability) when it has one; else derived from voices.
  const backends = infos.length ? infos.filter((x) => x.available).map((x) => x.id) : [...new Set(all.map((v) => v.backend))]
  const nameOf = (id: string) => infos.find((x) => x.id === id)?.name ?? BACKEND_LABELS[id] ?? id
  const b = read(backend)
  const inBackend = all.filter((v) => v.backend === b)
  const cur = read(current)
  return (
    <Box direction="column" gap="md" padding="md">
      <Box direction="column" gap="xs">
        <Text weight="semibold">{read(on) ? `Voice mode on · ${read(chat)}` : 'Voice mode off'}</Text>
        {read(on) && read(notice) ? <Text tone="warning" size="sm">{read(notice)}</Text> : null}
        {read(on) && read(sttNotice) ? <Text tone="warning" size="sm">{read(sttNotice)}</Text> : null}
        {read(on) && read(sttInUse) ? <Text muted size="sm">{`Speech-to-text: ${read(sttInUse)}`}</Text> : null}
        {read(on) ? (
          <Text muted size="sm">
            {read(aec) ? 'Echo cancellation on' : 'Echo cancellation off'}
          </Text>
        ) : null}
        {read(on) && read(micInUse) ? <Text muted size="sm">{`Mic: ${read(micInUse)} · Speaker: ${read(speakerInUse)}`}</Text> : null}
        <Switch
          label={
            read(pinned)
              ? read(on) ? `Pinned to ${read(chat)}` : 'Pinned to the chat voice starts in'
              : read(on) ? `Pin to ${read(chat)} (now follows focus)` : 'Pin (now follows the focused workspace)'
          }
          checked={read(pinned)}
          onChange={(v) => (set(pinned, v), void settings.set('targetMode', v ? 'pinned' : 'follow'))}
        />
        <Button
          icon={read(on) ? 'stop' : 'play'}
          tone={read(on) ? 'danger' : 'accent'}
          onPress={async () => {
            const r = await plugin.request('voice.toggle', {})
            set(on, r.on)
            set(startError, r.on ? '' : r.message)
          }}
        >
          {read(on) ? 'Stop' : 'Start in this workspace'}
        </Button>
        {read(push) && read(on) ? (
          <Button icon="activity" onPress={() => plugin.request('voice.talk', {})}>
            {read(speaking) ? 'Send' : 'Talk'}
          </Button>
        ) : null}
        {read(on) && read(canReplay) ? (
          <Button icon={read(replaying) ? 'stop' : 'play'} onPress={() => plugin.request('voice.replay', {})}>
            {read(replaying) ? 'Stop replay' : 'Replay last reply'}
          </Button>
        ) : null}
        <Text muted size="sm">
          {read(push) ? 'Ctrl+Shift+Space: talk, then again to send · Ctrl+Alt+V: voice off' : 'Ctrl+Shift+Space: voice on/off'}
        </Text>
      </Box>
      <Box direction="column" gap="xs">
        <Text weight="semibold">{read(speaking) ? 'Hearing you…' : 'Heard'}</Text>
        <Box padding="sm" border radius="sm" background={read(heard)?.final === false ? 'muted' : 'none'}>
          {read(heard) ? (
            <Text>{read(heard)!.text || '…'}</Text>
          ) : (
            <Text muted size="sm">
              What you say shows here as you say it.
            </Text>
          )}
        </Box>
      </Box>
      {!read(serverUrl) ? (
      <Box direction="column" gap="xs">
        <Text weight="semibold">Set up the voice server</Text>
        <Text muted size="sm">
          Voice needs a voice server (the voice-harness project). Enter its realtime URL, for example wss://voice.example:8770/v1/realtime.
        </Text>
        <Input
          label="Voice server URL"
          value={read(serverDraft)}
          placeholder="wss://voice.example:8770/v1/realtime"
          onChange={(v) => set(serverDraft, v)}
          onSubmit={() => void testServer(true)}
        />
        <Button icon="check" tone="accent" onPress={() => testServer(true)}>
          Test connection
        </Button>
        {read(serverResult) ? (
          <Text tone={read(serverResult)!.ok ? 'success' : 'danger'} size="sm">{read(serverResult)!.message}</Text>
        ) : null}
        {read(startError) ? <Text tone="danger" size="sm">{read(startError)}</Text> : null}
      </Box>
      ) : null}
      {read(sttError) ? <Text muted size="sm">{read(sttError)}</Text> : null}
      {read(error) ? <Text tone="danger">{read(error)}</Text> : null}
      <Collapsible
        title="Settings"
        description={settingsSummary()}
        open={read(settingsOpen)}
        onChange={(v) => set(settingsOpen, v)}
      >
        <Box direction="column" gap="md">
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
          {read(inputs).length || read(outputs).length ? (
            <>
              <Select
                label="Microphone"
                value={read(deviceMatch) || NONE}
                options={deviceOptions(read(inputs), read(deviceMatch), 'System default')}
                onChange={(v) => {
                  const val = v === NONE ? '' : v
                  set(deviceMatch, val)
                  void settings.set('deviceMatch', val)
                }}
              />
              <Select
                label="Speaker"
                value={read(outputMatch) || NONE}
                options={deviceOptions(read(outputs), read(outputMatch), "Same device as the mic, else system default")}
                onChange={(v) => {
                  const val = v === NONE ? '' : v
                  set(outputMatch, val)
                  void settings.set('outputMatch', val)
                }}
              />
              <Button size="sm" onPress={() => loadDevices()}>Refresh devices</Button>
            </>
          ) : null}
          <Switch
            label="Push to talk (Ctrl+Shift+Space)"
            checked={read(push)}
            onChange={(v) => (set(push, v), void settings.set('turnTaking', v ? 'push' : 'auto'))}
          />
          {read(serverUrl) ? (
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
                options={[
                  { value: STT_DEFAULT, label: read(sttDefault) ? `Server default (${read(sttDefault)})` : 'Server default' },
                  ...read(sttModels).map((m) => ({
                    value: m.id,
                    label: `${m.description || m.id}${m.available ? '' : ' (unavailable)'}`,
                    disabled: !m.available
                  }))
                ]}
                onChange={(id) => void chooseStt(id)}
              />
              <Box direction="row" gap="sm">
                <Text muted size="sm">{`Server: ${read(serverUrl)}`}</Text>
                <Button size="sm" onPress={() => testServer(false)}>Test</Button>
              </Box>
              {read(serverResult) ? (
                <Text tone={read(serverResult)!.ok ? 'success' : 'danger'} size="sm">{read(serverResult)!.message}</Text>
              ) : null}
            </>
          ) : null}
          <Text muted size="sm">
            A change applies straight away, even mid-conversation.
          </Text>
        </Box>
      </Collapsible>
    </Box>
  )
}
