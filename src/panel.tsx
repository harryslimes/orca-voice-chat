// Pick the voice: first the TTS model (the server's backend), then a voice it offers.
import { Box, Button, Select, Switch, Text, atom, h, plugin, read, set, settings, type PanelContext } from 'orca'
import type { BackendInfo, VoiceInfo, VoiceState } from './protocol'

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
type Heard = { itemId: string; text: string; final: boolean; at: number }
// Only the turn in progress, or the last one: the chat already keeps the history.
const heard = atom<Heard | null>(null)
const lastFinal = atom<Heard | null>(null)
const speaking = atom(false)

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

async function load(): Promise<void> {
  const r = await plugin.request('voices.list', {})
  set(voices, r.voices)
  set(backendInfo, r.backends ?? [])
  set(current, r.current)
  set(backend, backendOf(r.current))
  set(error, r.error ?? '')
}

function applyState(s: VoiceState): void {
  set(on, s.on)
  set(chat, s.chat)
  set(aec, s.aec ?? false)
  set(notice, s.notice ?? '')
  if (s.mode) set(pinned, s.mode === 'pinned')
}

async function choose(id: string): Promise<void> {
  set(current, id)
  await settings.set('voice', id)
  await plugin.request('voice.apply', { voice: id })
}

export function setup(ctx: PanelContext): void {
  void settings.get('turnTaking').then((v) => set(push, v === 'push'))
  void settings.get('patience').then((v) => set(patience, typeof v === 'string' ? v : 'patient'))
  ctx.subscriptions.push(settings.onDidChange(({ key }) => {
    if (key === 'turnTaking') void settings.get('turnTaking').then((v) => set(push, v === 'push'))
    if (key === 'patience') void settings.get('patience').then((v) => set(patience, typeof v === 'string' ? v : 'patient'))
  }))
  void load().catch((e: unknown) => set(error, e instanceof Error ? e.message : String(e)))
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
        {read(on) ? (
          <Text muted size="sm">
            {read(aec) ? 'Echo cancellation on' : 'Echo cancellation off'}
          </Text>
        ) : null}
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
          }}
        >
          {read(on) ? 'Stop' : 'Start in this workspace'}
        </Button>
        {read(push) && read(on) ? (
          <Button icon="activity" onPress={() => plugin.request('voice.talk', {})}>
            {read(speaking) ? 'Send' : 'Talk'}
          </Button>
        ) : null}
        <Text muted size="sm">
          {read(push) ? 'Ctrl+Shift+Space: talk, then again to send · Ctrl+Alt+V: voice off' : 'Ctrl+Shift+Space: voice on/off'}
        </Text>
      </Box>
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
      {read(error) ? <Text tone="danger">{read(error)}</Text> : null}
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
      <Text muted size="sm">
        A change applies straight away, even mid-conversation.
      </Text>
    </Box>
  )
}
