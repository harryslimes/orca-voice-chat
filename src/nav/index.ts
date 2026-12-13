// Navigation (experimental): say where to go in Orca ("Orca, open the ports") and a decision model walks a
// navigation map of the live app (map.ts) to the place or action. Off by default: the Navigation setting
// (navEnabled) turns it on. While it is off nothing here runs: no map is built, no decision server is asked,
// no events are followed and the view is not polled; the panel requests answer "Navigation is off".
//
// voice-chat's worker calls initNav once, setNavEnabled when the setting changes, and navGo / navSpoken for
// a navigation turn: all in-process.
import type { OrcaWorkerApi } from 'orca/worker'
import { readSnapshot } from './snapshot.ts'
import type { NavReply } from './protocol.ts'
import { toReply } from './reply.ts'
import { CONFIRM_MS, isOpen } from './confirm.ts'
import { leaves } from './map.ts'
import { catalogSeen, cliRun, current, currentMap, decisionModels, initEngine, markDirty, noteUse, orcaVersionSeen, rebuild, setting, stopEngine, summary, useCli } from './engine.ts'
import { parseDecisionServers, SEED_DECISION_SERVERS } from './decision-servers.ts'
import { go, initGo } from './go.ts'
import { initAct } from './go-act.ts'
import { initPerform, perform } from './worker-perform.ts'
import { initReads, pendingAnswer, readState, writeState } from './worker-reads.ts'
import { initHistory, loadHistory, pollView, readView, recordLocation, UI_POLL_MS } from './worker-history.ts'

export { setVoiceControlRunner, type VoiceControl } from './voice-controls.ts'
export type { NavReply } from './protocol.ts'

/** What navigation needs from the rest of the plugin: the Orca CLI (the shared cliPath setting). */
export type NavHost = { cliPath: () => Promise<string> }

/** The answer while the Navigation setting is off. */
export const NAV_OFF = 'Navigation is off'

let orca: OrcaWorkerApi
let host: NavHost
let on = false
let starting: Promise<void> | null = null
let pollTimer: ReturnType<typeof setInterval> | null = null

/** Plain JSON only: the host refuses the undefined fields a value may carry. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

const off = (): Error => new Error(`${NAV_OFF}: turn on Navigation (experimental) in Settings, Plugins, Voice chat`)

/** Whether navigation is on (the setting) and started. */
export const navOn = (): boolean => on

/** Once, at activation: wiring only. Nothing is read or built until setNavEnabled(true). */
export function initNav(api: OrcaWorkerApi, h: NavHost): void {
  orca = api
  host = h
  initEngine(api)
  initReads(api)
  initPerform(api, { run: cliRun })
  initHistory(api, { map: currentMap, perform: (a) => perform(a) })
  initGo(api)
  initAct(api)

  const ready = async (): Promise<void> => {
    if (!on) throw off()
    await starting
  }
  orca.commands.register('voice-chat.navRebuild', async () => {
    if (!on) return NAV_OFF
    await starting
    return `Navigation map rebuilt: ${leaves(await rebuild('asked')).length} places and actions`
  })
  orca.panels.handle('nav.summary', async () => {
    await ready()
    const { map, rebuiltBecause } = await current()
    return plain(summary(map, rebuiltBecause))
  })
  orca.panels.handle('nav.rebuild', async () => (await ready(), summary(await rebuild('asked'), 'asked')))
  orca.panels.handle('nav.map', async () => (await ready(), plain((await current()).map)))
  orca.panels.handle('nav.history', async () => (await ready(), plain(await loadHistory())))
  orca.panels.handle('nav.inputs', async () => {
    await ready()
    await current()
    const snapshot = await readSnapshot(orca, orcaVersionSeen(), (m) => orca.log(m), cliRun())
    return plain({ snapshot, catalog: catalogSeen()! })
  })
  orca.panels.handle('nav.perform', async ({ nodeId }) => {
    await ready()
    const node = (await current()).map.nodes[nodeId]
    if (!node?.action) throw Object.assign(new Error(`no action node ${nodeId}`), { code: 'invalid_params' })
    const performed = await perform(node.action)
    await noteUse(node.id)
    return { performed }
  })
  // Setup from the CLI (`orca plugin dev request . nav.configure --data '{...}'`); works with navigation off too.
  orca.panels.handle('nav.configure', async (input) => {
    for (const [k, v] of Object.entries(input)) await orca.settings.set(k, v)
    return { ok: true as const }
  })
  // The panel's decision model picker: the models the chosen decision server lists (its /models).
  orca.panels.handle('nav.decisionModels', async (input) => {
    const url = String((input as { url?: unknown }).url ?? '')
    const server = parseDecisionServers(await setting('decisionServers', SEED_DECISION_SERVERS)).find((s) => s.url === url)
    return decisionModels(url, server?.key)
  })
  // Diagnostic: the view in front and the Settings page, as the history reads them.
  orca.panels.handle('nav.ui', async () => (await ready(), plain((await readView()) ?? { view: 'unknown', settingsPage: null })))
  // The panel's "Where to?", and typed requests from the CLI: the same turn a voice turn runs.
  orca.panels.handle('nav.go', async ({ utterance, dryRun }) => {
    await ready()
    return toReply(await go(utterance, dryRun, 'request'))
  })

  // Live names go stale when workspaces come and go or focus moves; the next request rebuilds.
  orca.events.on('workspace.created', () => {
    if (on) markDirty('workspace created')
  })
  orca.events.on('workspace.removed', () => {
    if (on) markDirty('workspace removed')
  })
  orca.events.on('workspace.changed', () => {
    if (!on) return
    markDirty('focus or terminals changed')
    void recordLocation()
  })
}

/** The Navigation setting changed (or was read at activation). Starting reads the CLI and builds the map in the background. */
export function setNavEnabled(enabled: boolean): Promise<void> {
  if (enabled === on) return starting ?? Promise.resolve()
  on = enabled
  if (!enabled) {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = null
    stopEngine()
    orca.log('navigation off')
    return Promise.resolve()
  }
  starting = (async () => {
    await useCli(await host.cliPath())
    if (!on) return
    // Where the person starts is the first place to go back from.
    void recordLocation()
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(() => void pollView().catch(() => undefined), UI_POLL_MS)
    void pendingAnswer()
    void current()
      .then(({ rebuiltBecause }) => rebuiltBecause && orca.log(`map: ${rebuiltBecause}`))
      .catch((err) => orca.log(`map: ${String(err)}`))
  })().catch((err) => orca.log(`navigation: ${String(err)}`))
  return starting
}

/** A setting the map is built from changed (options per step, shortcut slots, the CLI). */
export async function navSettingChanged(key: string): Promise<void> {
  if (!on) return
  if (key === 'cliPath') await useCli(await host.cliPath())
  markDirty('settings changed')
}

/** One navigation turn, in-process: what voice says, and the confirm question's window when it asks. */
export async function navGo(utterance: string, opts: { dryRun?: boolean; source?: string } = {}): Promise<NavReply> {
  if (!on) return { outcome: 'error', said: NAV_OFF, steps: 0, ms: 0 }
  await starting
  const said = utterance.trim()
  if (!said) return { outcome: 'error', said: 'Say where to go', steps: 0, ms: 0 }
  return toReply(await go(said, opts.dryRun === true, opts.source ?? 'voice'))
}

/**
 * The confirm question `id` has been spoken: the window for the yes (CONFIRM_MS) starts now, not when the
 * question was decided, which was before it was said.
 */
export async function navSpoken(id: string): Promise<{ open: boolean; expiresInMs?: number }> {
  if (!on) return { open: false }
  const state = await readState()
  const p = state.pending
  if (!p || p.id !== id || !isOpen(p, Date.now())) return { open: false }
  await writeState({ ...state, pending: { ...p, expiresAt: Date.now() + CONFIRM_MS } })
  return { open: true, expiresInMs: CONFIRM_MS }
}
