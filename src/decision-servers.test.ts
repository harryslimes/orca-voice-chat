import { assert, test } from 'orca/testing'
import { readFileSync } from 'node:fs'
import { activeDecisionServer, DEFAULT_DECISION_OPTIONS, LEGACY_DEFAULT_URL, migrateLegacyDecision, MAX_DECISION_OPTIONS, parseDecisionServers, SEED_DECISION_SERVERS } from './nav/decision-servers.ts'
import { startNavigation } from './navigation'
import { buildMap, type Snapshot } from './nav/map.ts'
import type { Catalog } from './nav/catalog.ts'

const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as {
  contributes: { settings: { key: string; default: unknown }[] }
}
const fx = JSON.parse(readFileSync(new URL('../eval/fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }

test('seeds: the GX10 decision servers, one nested (Qwen) and one flat (GLiDE), and GLiDE on a Mac', () => {
  const [qwen, glide, mac] = parseDecisionServers(SEED_DECISION_SERVERS)
  assert.deepEqual(qwen, { name: 'GX10 Qwen4-35B Decision', url: 'http://100.73.210.77:8094/v1', protocol: 'jev', menu: 'nested', options: 52, confirm: 0.6, key: '' })
  assert.deepEqual(glide, { name: 'GX10 GLiDE-2B (Flide)', url: 'http://100.73.210.77:8103/v1', protocol: 'jev', menu: 'flat', options: 52, confirm: 0.6, key: '' })
  assert.deepEqual(mac, { name: 'Mac GLiDE-2B (Flide)', url: 'http://127.0.0.1:8103/v1', protocol: 'jev', menu: 'flat', options: 52, confirm: 0.6, key: '' })
  assert.equal(manifest.contributes.settings.find((s) => s.key === 'decisionServers')?.default, SEED_DECISION_SERVERS, 'the manifest seeds the same list')
})

test('parse: name or bare URL, defaults, options and confirm clamped, key, and what is skipped', () => {
  const list = parseDecisionServers([
    '# a comment',
    'http://localhost:4000/v1',
    'Lite = https://lite.example/v1 | protocol=openai-json | key=LITE_KEY',
    'Odd = http://h:1/v1?x=a=b | options=999 | confirm=-1 | menu=sideways',
    'no scheme = wss://voice.example/v1/realtime',
    'Lite again = https://lite.example/v1',
    ''
  ].join('\n'))
  assert.deepEqual(list.map((s) => s.name), ['localhost:4000', 'Lite', 'Odd'])
  assert.deepEqual(list[0], { name: 'localhost:4000', url: 'http://localhost:4000/v1', protocol: 'openai-json', menu: 'nested', options: DEFAULT_DECISION_OPTIONS, confirm: 0.6, key: '' })
  assert.equal(list[1].key, 'LITE_KEY')
  assert.equal(list[2].url, 'http://h:1/v1?x=a=b', 'an = in the query is not a name separator')
  assert.equal(list[2].options, MAX_DECISION_OPTIONS)
  assert.equal(list[2].confirm, 0.6, 'a negative threshold falls back to the default')
  assert.equal(list[2].menu, 'nested', 'an unknown menu style is nested')
})

test('active: the picked URL while listed, else the first listed, else none', () => {
  const list = parseDecisionServers(SEED_DECISION_SERVERS)
  assert.equal(activeDecisionServer('http://100.73.210.77:8103/v1', list)?.menu, 'flat')
  assert.equal(activeDecisionServer('http://gone:1/v1', list)?.name, 'GX10 Qwen4-35B Decision')
  assert.equal(activeDecisionServer('', list)?.name, 'GX10 Qwen4-35B Decision')
  assert.equal(activeDecisionServer('', []), null)
})

test('migrate: the old single decision server becomes the first listed one, and nothing else changes', () => {
  const text = 'GX10 Qwen4-35B Decision = http://100.73.210.77:8094/v1 | protocol=jev'
  const next = migrateLegacyDecision({ url: 'http://mac.local:8000/v1', protocol: 'jev', options: 120, confirm: 0.4 }, text)
  assert.ok(next !== null)
  const list = parseDecisionServers(next)
  assert.deepEqual(list.map((s) => s.url), ['http://mac.local:8000/v1', 'http://100.73.210.77:8094/v1'])
  assert.deepEqual([list[0].protocol, list[0].menu, list[0].options, list[0].confirm], ['jev', 'nested', 120, 0.4])
  assert.equal(list[0].name, 'mac.local:8000 (moved)')
})

test('migrate: nothing to move for the built-in default URL, a URL already listed, or no URL', () => {
  assert.equal(migrateLegacyDecision({ url: LEGACY_DEFAULT_URL, protocol: 'openai-json', options: 52, confirm: 0.6 }, SEED_DECISION_SERVERS), null)
  assert.equal(migrateLegacyDecision({ url: 'http://100.73.210.77:8094/v1', protocol: 'jev', options: 52, confirm: 0.6 }, SEED_DECISION_SERVERS), null)
  assert.equal(migrateLegacyDecision({ url: '', protocol: 'jev', options: 52, confirm: 0.6 }, SEED_DECISION_SERVERS), null)
})

// Why: the settings move happens at activation, once, from the old keys to the list and the pick.
test('migrate at activation: the legacy settings are moved once, and the old keys are left alone', async () => {
  const values: Record<string, unknown> = {
    decisionUrl: 'http://mac.local:8000/v1',
    decisionProtocol: 'jev',
    maxOptions: 120,
    confirmBelow: 0.4,
    decisionServers: SEED_DECISION_SERVERS
  }
  const sets: [string, unknown][] = []
  const stored = new Map<string, unknown>()
  const stub = {
    api: { major: 1, minor: 10 },
    log: () => {},
    settings: {
      get: async (key: string) => values[key],
      set: async (key: string, value: unknown) => {
        sets.push([key, value])
        values[key] = value
      }
    },
    storage: { get: async (key: string) => stored.get(key) ?? null, set: async (key: string, value: unknown) => void stored.set(key, value) }
  }
  startNavigation(stub as never, { cliPath: async () => '', controls: {} as never })
  await new Promise((done) => setTimeout(done, 0))
  const picked = sets.find(([k]) => k === 'decisionServer')
  assert.deepEqual(picked, ['decisionServer', 'http://mac.local:8000/v1'])
  assert.equal(parseDecisionServers(String(values.decisionServers))[0].url, 'http://mac.local:8000/v1')
  assert.equal(values.decisionUrl, 'http://mac.local:8000/v1', 'the old setting is left as it was')
  assert.equal(stored.get('decisionMigrated'), true)

  sets.length = 0
  startNavigation(stub as never, { cliPath: async () => '', controls: {} as never })
  await new Promise((done) => setTimeout(done, 0))
  assert.equal(sets.filter(([k]) => k.startsWith('decision')).length, 0, 'a second activation moves nothing')
})

test('flat menu: one list of leaves at the server\'s max (52 for GLiDE-2B): the views, the recent places, then retrieval', () => {
  const map = buildMap(fx.snapshot, fx.catalog, { strategy: 'flat', maxOptions: 52 })
  const root = map.nodes[map.rootId]
  assert.equal(root.kind, 'menu')
  assert.equal(map.style, 'flat')
  assert.equal(map.budget?.maxOptions, 52)
  assert.ok((root.children ?? []).length + 1 <= 52 - (map.budget?.retrievalSlots ?? 0), 'the root holds the stable and recent leaves; the rest are free slots for retrieval')
  assert.ok((root.children ?? []).every((id) => map.nodes[id]?.kind === 'action'), 'every option is an action')
  assert.equal(Object.values(map.nodes).filter((n) => n.kind === 'menu').length, 1, 'no sub-menus')
})
