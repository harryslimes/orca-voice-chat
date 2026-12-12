// Pick the voice: first the TTS model (the server's backend), then a voice it offers.
import { Box, Button, RelativeTime, Select, Text, atom, h, plugin, read, set, settings, update, type PanelContext } from 'orca'
import type { VoiceInfo } from './protocol'

const voices = atom<VoiceInfo[]>([])
const current = atom('')
const backend = atom('')
const error = atom('')
const on = atom(false)
const chat = atom('')
type Heard = { itemId: string; text: string; final: boolean; at: number }
// Newest first; kept across panel reloads for this Orca run.
const heard = atom<Heard[]>('heard', [], { persist: 'plugin' })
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
  set(current, r.current)
  set(backend, backendOf(r.current))
  set(error, r.error ?? '')
}

async function choose(id: string): Promise<void> {
  set(current, id)
  await settings.set('voice', id)
  await plugin.request('voice.apply', { voice: id })
}

export function setup(ctx: PanelContext): void {
  void load().catch((e: unknown) => set(error, e instanceof Error ? e.message : String(e)))
  void plugin.request('voice.state', {}).then((s) => (set(on, s.on), set(chat, s.chat)))
  ctx.subscriptions.push(plugin.on('voice.state', (s) => (set(on, s.on), set(chat, s.chat))))
  ctx.subscriptions.push(plugin.on('voice.hearing', (h) => set(speaking, h.speaking)))
  ctx.subscriptions.push(
    plugin.on('voice.heard', (h) =>
      update(heard, (list) => [h, ...list.filter((x) => x.itemId !== h.itemId)].slice(0, 20))
    )
  )
}

export default function Panel() {
  const all = read(voices)
  const backends = [...new Set(all.map((v) => v.backend))]
  const b = read(backend)
  const inBackend = all.filter((v) => v.backend === b)
  const cur = read(current)
  return (
    <Box direction="column" gap="md" padding="md">
      <Box direction="column" gap="xs">
        <Text weight="semibold">{read(on) ? `Voice mode on · ${read(chat)}` : 'Voice mode off'}</Text>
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
        <Text muted size="sm">
          Shortcut: Ctrl+Alt+V
        </Text>
      </Box>
      <Select
        label="Voice model"
        value={b}
        placeholder="Loading…"
        options={backends.map((x) => ({ value: x, label: BACKEND_LABELS[x] ?? x }))}
        onChange={(x) => {
          set(backend, x)
          const first = all.find((v) => v.backend === x)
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
        <Text weight="semibold">Heard</Text>
        {read(speaking) ? (
          <Text tone="accent" size="sm">
            Hearing you… the text appears when you pause (live text needs a server update)
          </Text>
        ) : null}
        {read(heard).length === 0 ? (
          <Text muted size="sm">
            What the server transcribes shows here, newest first.
          </Text>
        ) : (
          read(heard).map((x) => (
            <Box direction="column" gap="none" padding="xs" border radius="sm" background={x.final ? 'none' : 'muted'}>
              <Text>{x.text || '…'}</Text>
              <Text muted size="xs">
                <RelativeTime at={x.at} />
                {x.final ? '' : ' · still listening'}
              </Text>
            </Box>
          ))
        )}
      </Box>
      <Text muted size="sm">
        A change applies straight away, even mid-conversation.
      </Text>
    </Box>
  )
}
