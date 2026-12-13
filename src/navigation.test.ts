import { assert, test } from 'orca/testing'
import { readFileSync } from 'node:fs'
import { answerOf, NAV_OFF_REPLY, NAV_SETTING } from './navigation'
import { buildMap } from './nav/map.ts'
import { controlCommandId, VOICE_CONTROLS, voiceControlAction, withVoiceControls } from './nav/voice-controls.ts'
import { riskOf } from './nav/risk.ts'
import type { Catalog } from './nav/catalog.ts'
import type { SnapCommand, Snapshot } from './nav/map.ts'

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as {
  capabilities: { kind: string }[]
  contributes: { commands: { id: string; title: string; callableByPlugins?: boolean }[]; settings: { key: string; title: string; default: unknown }[] }
}

test('a navigation reply is said as it is; a confirm keeps its question', () => {
  assert.deepEqual(answerOf({ outcome: 'went', said: 'Now in snowstorm lite', steps: 1, ms: 300 }), { outcome: 'went', said: 'Now in snowstorm lite' })
  const pending = { id: 'p1', question: 'Confirm: run Rename tab?', expiresInMs: 8000 }
  assert.deepEqual(answerOf({ outcome: 'confirm', said: pending.question, pending, steps: 1, ms: 300 }), { outcome: 'confirm', said: pending.question, pending })
  assert.deepEqual(answerOf({ outcome: 'cancelled', said: 'Cancelled', steps: 0, ms: 0 }), { outcome: 'cancelled', said: 'Cancelled' })
})

test('Navigation is an experimental setting, off by default', () => {
  const s = manifest.contributes.settings.find((x) => x.key === NAV_SETTING)
  assert.equal(s?.title, 'Navigation (experimental)')
  assert.equal(s?.default, false)
  assert.ok(NAV_OFF_REPLY.startsWith('Navigation is off'))
})

test('no command is callable by other plugins, and none names voice-nav', () => {
  for (const c of manifest.contributes.commands) {
    assert.equal(c.callableByPlugins, undefined, c.id)
    assert.ok(!c.id.includes('voice-nav'), c.id)
  }
})

test('the Voice panel controls the map offers are the palette commands, by title', () => {
  for (const { control, title } of VOICE_CONTROLS) {
    const cmd = manifest.contributes.commands.find((c) => `plugin:local.voice-chat/${c.id}` === controlCommandId(control))
    assert.equal(cmd?.title, title, control)
    assert.deepEqual(voiceControlAction(controlCommandId(control)), { type: 'voice.control', control })
    assert.equal(riskOf({ type: 'voice.control', control }).risk, 'safe', control)
  }
  assert.equal(voiceControlAction('plugin:local.voice-chat/voice-chat.toggle'), null)
})

const catalog: Catalog = { hostApi: '1.11', hash: 'h', source: 'test', actions: [{ action: 'app.settings', label: 'Settings', hint: '' }], methods: [] }
const snap = (commands: SnapCommand[]): Snapshot => ({ orcaVersion: '1', modern: true, projects: [], workspaces: [], focused: null, chats: [], tabs: [], pages: [], commands })

test('the map runs the Voice panel controls in-process, whatever Orca lists, and no other own command', () => {
  // Orca lists this plugin's commands as not callable (no callableByPlugins), or may leave them out.
  const listed: SnapCommand[] = [
    { id: 'app.settings', title: 'Settings', source: 'orca', pluginKey: null, callable: false },
    { id: controlCommandId('muteSpeech'), title: VOICE_CONTROLS.find((c) => c.control === 'muteSpeech')!.title, source: 'plugin', pluginKey: 'local.voice-chat', callable: false },
    { id: 'plugin:local.voice-chat/voice-chat.toggle', title: 'Voice chat: start or stop', source: 'plugin', pluginKey: 'local.voice-chat', callable: false },
    { id: 'plugin:local.other/other.thing', title: 'Other thing', source: 'plugin', pluginKey: 'local.other', callable: false }
  ]
  const all = withVoiceControls(listed)!
  assert.equal(all.length, listed.length + VOICE_CONTROLS.length - 1)
  const map = buildMap(snap(all), catalog, { now: 0 })
  for (const { control } of VOICE_CONTROLS) assert.deepEqual(map.nodes[`cmd:${controlCommandId(control)}`]?.action, { type: 'voice.control', control })
  assert.equal(map.nodes['cmd:plugin:local.voice-chat/voice-chat.toggle'], undefined)
  assert.equal(map.nodes['cmd:plugin:local.other/other.thing'], undefined)
})

test('capabilities: only what voice and navigation use', () => {
  assert.deepEqual(manifest.capabilities.map((c) => c.kind).sort(), ['agent:launch', 'agent:read', 'agent:respond', 'notifications:show', 'secrets:own', 'settings:own', 'storage:own', 'workspace:read', 'workspace:write'])
})
