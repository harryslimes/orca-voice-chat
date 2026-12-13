// The worker's side of "go back" and "go forward": Orca's app history when the host has it (app-walk.ts,
// backend.ts), else navigation's own stack of places (history.ts), kept from events and a poll of the view.
// Split out of worker.ts; initHistory gives it the host and the worker's map and perform.
import type { OrcaWorkerApi } from 'orca/worker'
import { VIEW_COMMANDS, type NavAction, type NavMap, type NavNode } from './map.ts'
import { type Alive, emptyHistory, HISTORY_KEY, liveIds, placeOf, record as recordPlace, type Location, type NavHistory, type Place, type PlaceNames, walk } from './history.ts'
import type { HistoryCommand } from './steps.ts'
import { APP_HISTORY, appHistoryUsable, type AppEntry, type AppHistory } from './backend.ts'
import { walkApp } from './app-walk.ts'

let orca: OrcaWorkerApi
let deps: { map: () => NavMap | null; perform: (a: NavAction) => Promise<string> }

export function initHistory(api: OrcaWorkerApi, d: typeof deps): void {
  orca = api
  deps = d
}

/** Navigation history updates run one at a time: events and navigations can land together. */
let historyLock: Promise<unknown> = Promise.resolve()
export function withHistory<T>(fn: () => Promise<T>): Promise<T> {
  const next = historyLock.then(fn, fn)
  historyLock = next.catch(() => undefined)
  return next
}

export async function loadHistory(): Promise<NavHistory> {
  try {
    return ((await orca.storage.get(HISTORY_KEY)) as NavHistory | null) ?? emptyHistory()
  } catch {
    return emptyHistory()
  }
}

export async function saveHistory(h: NavHistory): Promise<void> {
  await orca.storage.set(HISTORY_KEY, h as unknown as Parameters<typeof orca.storage.set>[1])
}

/** A workspace's name for people: a generic branch name ("main") gets its project ("alpha (main)"). */
export function workspaceLabel(name: string, project: string | null, branch: string | null): string {
  const generic = !name || /^(main|master|develop|trunk)$/i.test(name) || name === branch
  return generic && project ? `${project} (${name || branch})` : name
}

/** The view in front and the Settings page shown (host API 1.11), or null. */
export async function readView(): Promise<{ view: string; settingsPage: string | null } | null> {
  if (!orca.host.has('ui.readState')) return null
  const ui = await orca.host.call('ui.readState').catch(() => null)
  return ui ? { view: ui.view, settingsPage: ui.settingsPage } : null
}

/** Where the person is now: the view in front (a Settings page, Tasks, ...), the focused workspace and its active tab. */
export async function readLocation(): Promise<Location | null> {
  const [ctx, ui] = await Promise.all([orca.host.call('workspace.readContext').catch(() => null), readView()])
  if (!ctx?.workspaceId) return null
  const tabs = orca.host.has('tabs.list') ? (await orca.host.call('tabs.list', { workspaceId: ctx.workspaceId }).catch(() => ({ tabs: [] }))).tabs : []
  const active = tabs.find((t) => t.active)
  // The workspace's name as the map shows it ("alpha (main)" for a generic branch name), else Orca's display name.
  const row = (await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null))?.workspaces.find((w) => w.id === ctx.workspaceId)
  return {
    workspaceId: ctx.workspaceId,
    workspaceName: row ? workspaceLabel(row.name, row.project ?? null, row.branch) : ctx.displayName,
    ...(active ? { tab: { tabId: active.tabId, kind: active.kind, label: active.label, agentSessionId: active.agentSessionId } } : {}),
    ...(ui ? { view: ui.view, settingsPage: ui.settingsPage } : {})
  }
}

/** A Settings page's or a view's name as the map says it ("Chat UI settings", "Tasks"). */
export function placeNames(): PlaceNames {
  const nodes = deps.map()?.nodes ?? {}
  return {
    settings: (page) => nodes[`settings:${page}`]?.label ?? (page === 'general' ? 'Settings' : `${page} settings`),
    view: (view) => nodes[`cmd:${VIEW_COMMANDS[view]}`]?.label ?? view
  }
}

/** The location as a place in the history. */
const placeHere = (loc: Location): Place => placeOf(loc, VIEW_COMMANDS, placeNames())

/**
 * Orca sends no event when the view in front changes (Settings opened by a click, a Settings page
 * picked, Tasks opened from the rail): look every UI_POLL_MS, and record a change as a place.
 */
export const UI_POLL_MS = 1000
let lastView = ''
export async function pollView(): Promise<void> {
  if (appHistoryUsable(orca.host.has)) return
  const ui = await readView()
  if (!ui) return
  const sig = `${ui.view}|${ui.settingsPage ?? ''}`
  if (sig === lastView) return
  lastView = sig
  await recordLocation()
}

/** The location changed (an event, or after a navigation): record it as a place, unless it is where the person already is. */
export async function recordLocation(): Promise<void> {
  // The app's own history records the places (feat/plugin-history): the stack below is the fallback only.
  if (appHistoryUsable(orca.host.has)) return
  await withHistory(async () => {
    const loc = await readLocation()
    if (!loc) return
    await saveHistory(recordPlace(await loadHistory(), placeHere(loc), Date.now()))
  }).catch((err) => orca.log(`history not recorded: ${err instanceof Error ? err.message : String(err)}`))
}

/** After a navigation that moved the person: record where they are now (a Settings page and a view included). */
export async function noteNav(_node: NavNode): Promise<void> {
  await recordLocation()
}

/** Performs a back move: a place in another workspace is reached by opening that workspace first. */
export async function performPlace(place: Place): Promise<string> {
  const here = await readLocation()
  // A place in a workspace, from Settings or another view: opening the workspace brings it to the front.
  const away = here?.view !== undefined && here.view !== 'terminal'
  if (place.ws && place.action.type !== 'workspace.open' && (here?.workspaceId !== place.ws || away)) await deps.perform({ type: 'workspace.open', workspaceId: place.ws })
  return deps.perform(place.action)
}

/**
 * Which stacked places are still there, checked against Orca's own lists now: workspace.list for the
 * workspace, and tabs.list of that workspace for a tab or chat. Settings pages and projects are checked
 * against the map. A place that can't be checked counts as gone.
 */
export async function verifiedAlive(map: NavMap, h: NavHistory): Promise<Alive> {
  const mapLive = liveIds(map)
  const rows = await orca.host.call('workspace.list', { includeStatus: false }).catch(() => null)
  if (!rows) return (p) => p.keys.some((k) => mapLive.has(k))
  const wsIds = new Set(rows.workspaces.map((w) => w.id))
  const tabLists = new Map<string, Promise<{ tabId: string; agentSessionId: string | null }[] | null>>()
  const tabsOf = (ws: string) => {
    if (!tabLists.has(ws)) tabLists.set(ws, orca.host.call('tabs.list', { workspaceId: ws }).then((r) => r.tabs, () => null))
    return tabLists.get(ws)!
  }
  const verdict = new Map<string, boolean>()
  for (const p of h.places) {
    const a = p.action
    let ok: boolean
    // A Settings page, a project or a view: there while the map can open it.
    if (!p.ws || a.type === 'settings.open' || a.type === 'project.open') ok = p.keys.some((k) => mapLive.has(k))
    else if (!p.ws || !wsIds.has(p.ws)) ok = false
    else if (a.type === 'workspace.open') ok = true
    else {
      const tabs = await tabsOf(p.ws)
      if (a.type === 'tabs.activate') ok = !!tabs && tabs.some((t) => t.tabId === a.tabId)
      else ok = !!tabs && a.type === 'chat.open' && tabs.some((t) => t.agentSessionId === a.sessionId)
    }
    verdict.set(p.keys[0], ok)
  }
  return (p) => verdict.get(p.keys[0]) ?? false
}

/**
 * Go back or forward, `cmd.steps` places: Orca's own history when the host has it (the arrows' history,
 * backend.ts), else navigation's stack (history.ts). Null when there is no place that way.
 */
export async function walkHistory(map: NavMap, cmd: HistoryCommand): Promise<{ performed: string; label: string } | null> {
  if (appHistoryUsable(orca.host.has)) return walkAppHistory(cmd)
  return withHistory(async () => {
    const h = await loadHistory()
    const w = walk(h, await verifiedAlive(map, h), Date.now(), cmd.dir, cmd.steps)
    const stack = `stack ${h.places.map((p, i) => `[${i === h.pos ? '*' : ''}${i} ${p.label}]`).join(' ')}`
    if (!w) {
      orca.log(`go back/forward: ${cmd.dir} ${cmd.steps}: ${stack}; nothing that way`)
      return null
    }
    const performed = await performPlace(w.place)
    await saveHistory(w.h)
    orca.log(`go back/forward: ${cmd.dir} ${cmd.steps}: ${stack}; chose ${w.place.label}; ${performed}`)
    return { performed, label: w.place.label }
  })
}

/** navigation.back / navigation.forward (app-walk.ts), logged: `moved` 0 is nothing that way, not an error. */
export function walkAppHistory(cmd: HistoryCommand): Promise<{ performed: string; label: string } | null> {
  return walkApp(
    {
      call: hostCall,
      focused: async () => (await orca.host.call('workspace.readContext').catch(() => null))?.workspaceId ?? null,
      labelOf: entryLabel,
      log: (line) => orca.log(`go back/forward: ${line}`)
    },
    cmd
  )
}

/** An app-history entry by the name direct navigation says: the map's workspace label ("OpenResearcher (main)"). */
export function entryLabel(e: AppEntry): string {
  if (e.kind === 'workspace' && e.workspaceId) return deps.map()?.nodes[`ws:${e.workspaceId}`]?.label ?? e.label
  return e.label
}

/** Orca's app history, read per turn when the host has it (null otherwise: the stack is used). */
export async function readAppHistory(): Promise<AppHistory | null> {
  if (!appHistoryUsable(orca.host.has)) return null
  return ((await hostCall(APP_HISTORY.history).catch(() => null)) as AppHistory | null) ?? null
}

/** A host method the typings don't name yet (navigation.*, feat/plugin-history): called by name. */
export function hostCall(method: string, params?: unknown): Promise<unknown> {
  return (orca.host.call as unknown as (m: string, p?: unknown) => Promise<unknown>)(method, params)
}

