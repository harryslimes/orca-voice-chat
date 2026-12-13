// The Voice panel's Navigation section (what was the voice-nav plugin's own panel). Shown only while the
// "Navigation (experimental)" setting is on: type what you'd say, see where it went and the steps taken.
import { Badge, Box, Button, Collapsible, Input, Row, Select, Switch, Text, atom, h, plugin, read, set, settings, type PanelContext } from 'orca'
import type { GoResult, MapSummary } from './nav/protocol'
import { activeDecisionServer, parseDecisionServers, type DecisionServer } from './nav/decision-servers'

/** The Navigation setting (navEnabled): off by default. */
export const navOn = atom(false)
const open = atom(false)
const said = atom('said', '', { persist: 'plugin' })
const dry = atom('dry', false, { persist: 'plugin' })
const busy = atom(false)
const info = atom<MapSummary | null>(null)
const last = atom<GoResult | null>(null)
const error = atom('')
/** The "Say where I landed" setting (sayLanding): off, a place move says nothing. */
const sayLanding = atom(true)
// The decision servers (decisionServers), the one in use (decisionServer, by URL) and its model (decisionModel).
const decisionServers = atom<DecisionServer[]>([])
const decisionUrl = atom('')
const decisionModel = atom('')
const decisionModels = atom<string[]>([])
const decisionModelsError = atom('')

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function loadSummary(): void {
  if (!read(navOn)) return
  void plugin
    .request('nav.summary')
    .then((s) => set(info, s))
    .catch((e: unknown) => set(error, message(e)))
}

async function go(): Promise<void> {
  const utterance = read(said).trim()
  if (!utterance) return
  set(busy, true)
  set(error, '')
  try {
    // The steps arrive with the nav.result event (GoResult); the reply is the spoken summary.
    await plugin.request('nav.go', { utterance, dryRun: read(dry) }, { timeoutMs: 120000 })
  } catch (err) {
    set(error, message(err))
  } finally {
    set(busy, false)
  }
}

async function rebuild(): Promise<void> {
  try {
    set(info, await plugin.request('nav.rebuild'))
  } catch (err) {
    set(error, message(err))
  }
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** The model ids the decision server in use lists (nav.decisionModels, read from its /models). */
async function loadDecisionModels(url: string): Promise<void> {
  set(decisionModels, [])
  set(decisionModelsError, '')
  if (!url) return
  try {
    const r = (await plugin.request('nav.decisionModels', { url })) as { models: string[]; error?: string }
    set(decisionModels, r.models)
    set(decisionModelsError, r.error ?? '')
  } catch (err) {
    set(decisionModelsError, message(err))
  }
}

/** Picking a decision server applies at once, like the voice server: its own model is picked afterwards. */
async function pickDecisionServer(url: string): Promise<void> {
  set(decisionUrl, url)
  set(decisionModel, '')
  await settings.set('decisionServer', url)
  await settings.set('decisionModel', '')
  await loadDecisionModels(url)
}

async function pickDecisionModel(model: string): Promise<void> {
  set(decisionModel, model)
  await settings.set('decisionModel', model)
}

function decisionSettings(): void {
  void settings.get('decisionServers').then((v) => set(decisionServers, parseDecisionServers(text(v))))
  void settings.get('decisionServer').then((v) => {
    set(decisionUrl, text(v))
    void loadDecisionModels(text(v))
  })
  void settings.get('decisionModel').then((v) => set(decisionModel, text(v)))
}

export function navSetup(ctx: PanelContext): void {
  const applyOn = (v: unknown): void => {
    set(navOn, v === true)
    loadSummary()
  }
  void settings.get('navEnabled').then(applyOn)
  void settings.get('sayLanding').then((v) => set(sayLanding, v !== false))
  decisionSettings()
  ctx.subscriptions.push(
    settings.onDidChange(({ key }) => {
      if (key === 'navEnabled') void settings.get('navEnabled').then(applyOn)
      if (key === 'sayLanding') void settings.get('sayLanding').then((v) => set(sayLanding, v !== false))
      if (key === 'decisionServers' || key === 'decisionServer' || key === 'decisionModel') decisionSettings()
    })
  )
  ctx.subscriptions.push(plugin.on('nav.result', (r) => set(last, r)))
}

function resultLine(r: GoResult): string {
  if (r.result === 'action' && r.blocked) return `Found ${r.label}, but can't go there`
  if (r.result === 'action') return `${r.dryRun ? 'Would go to' : 'Went to'}: ${r.label}`
  return r.result === 'none' ? 'Nothing matched' : `Error: ${r.error}`
}

function lastResult(r: GoResult) {
  return (
    <Box direction="column" gap="xs">
      <Text size="sm">{resultLine(r)}</Text>
      {r.ask ? <Text tone="warning" size="sm">{`Asked: ${r.ask.question} Say confirm or cancel within ${Math.round(r.ask.expiresInMs / 1000)} s.`}</Text> : null}
      {r.cancelled ? <Text muted size="sm">Cancelled</Text> : null}
      {r.undone ? <Text muted size="sm">{`Undone: ${r.undone.what}${r.undone.walked ? ' (walking back)' : ''}`}</Text> : null}
      {r.blocked ? <Text tone="warning" size="sm">{r.blocked}</Text> : null}
      {r.note ? <Text tone="warning" size="sm">{r.note}</Text> : null}
      {r.steps.map((st) => (
        <Text muted size="xs">{`${st.menu} → ${st.chosenId} (${st.options} options, ${Math.round(st.latencyMs)} ms)`}</Text>
      ))}
    </Box>
  )
}

/** The decision server and its model, picked like the voice server (applied at once). */
function decisionPickers() {
  const list = read(decisionServers)
  if (!list.length) return <Text muted size="sm">List decision servers in the plugin settings (Navigation: decision servers).</Text>
  const picked = activeDecisionServer(read(decisionUrl), list)
  const models = read(decisionModels)
  const model = read(decisionModel) || models[0] || ''
  return (
    <Box direction="column" gap="xs">
      <Select label="Decision server" value={picked?.url ?? ''} options={list.map((s) => ({ value: s.url, label: s.name }))} onChange={(url) => void pickDecisionServer(url)} />
      <Select
        label="Decision model"
        value={model}
        placeholder={read(decisionModelsError) ? 'Unavailable' : 'Loading…'}
        options={(model && !models.includes(model) ? [model, ...models] : models).map((m) => ({ value: m, label: m }))}
        onChange={(m) => void pickDecisionModel(m)}
      />
      {read(decisionModelsError) ? <Text tone="warning" size="xs">{`Can't list its models: ${read(decisionModelsError)}`}</Text> : null}
    </Box>
  )
}

/** The Navigation section; nothing at all while navigation is off. */
export function navSection() {
  if (!read(navOn)) return null
  const s = read(info)
  const r = read(last)
  return (
    <Collapsible
      title="Navigation (experimental)"
      description={s ? `${s.actions} places · Ctrl+' next turn · Ctrl+; command mode` : "Ctrl+' next turn · Ctrl+; command mode"}
      open={read(open)}
      onChange={(v) => (set(open, v), v ? loadSummary() : undefined)}
    >
      <Box direction="column" gap="sm">
        <Text muted size="xs">Experimental. Say "Orca, go to …" or type it here; a decision server picks the place.</Text>
        {decisionPickers()}
        <Input label="Where to?" placeholder="um, take me to the uh voice chat workspace" value={read(said)} onChange={(v) => set(said, v)} onSubmit={go} />
        <Row gap="xs">
          <Button size="sm" onPress={go} disabled={read(busy)}>{read(busy) ? 'Thinking…' : 'Go'}</Button>
          <Button size="sm" variant="ghost" onPress={rebuild}>Rebuild map</Button>
          {s ? <Badge tone={s.dirty ? 'warning' : 'accent'}>{`${s.actions} places`}</Badge> : null}
        </Row>
        <Switch label="Dry run (decide only)" checked={read(dry)} onChange={(v) => set(dry, v)} />
        <Switch label="Say where I landed" checked={read(sayLanding)} onChange={(v) => (set(sayLanding, v), void settings.set('sayLanding', v))} />
        <Switch label="Navigation (experimental)" checked={read(navOn)} onChange={(v) => (set(navOn, v), void settings.set('navEnabled', v))} />
        {read(error) ? <Text tone="danger" size="sm">{read(error)}</Text> : null}
        {r ? lastResult(r) : null}
        {s ? <Text muted size="xs">{`Orca ${s.orcaVersion}, host API ${s.hostApi}, map built ${new Date(s.builtAt).toLocaleTimeString()}`}</Text> : null}
      </Box>
    </Collapsible>
  )
}
