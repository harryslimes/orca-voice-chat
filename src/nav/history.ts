// Navigation history: the places the person has been, so "go back" can take them there.
//
// A place is anything navigation can go to: a workspace (local or paired), a tab, a chat, a Settings
// page or a project. The stack holds them newest first, and `pos` is where the person is now.
//
//   - A place is recorded when the location changes (tab.changed, workspace.changed) and after a
//     successful navigation. A place equal to the one at `pos` is skipped.
//   - A back move never pushes: it moves `pos` further down the stack. Repeating "go back" within
//     WALK_MS walks one more place each time. Any other change, or WALK_MS without a move, ends the
//     walk: the places ahead of `pos` are forgotten (as a browser does), so `pos` is the newest.
//   - A place whose target is gone from the navigation map is skipped (and dropped when walked past).
//
// Pure: the worker reads the live location and performs the moves; this file decides the stack.
import { DEFAULT_OPTIONS, leaves, type NavAction, type NavMap, type NavNode } from './map.ts'

export const HISTORY_KEY = 'navhistory'
export const HISTORY_MAX = 20
/** A "go back" repeated within this long walks one further back; after it, the walk ends. */
export const WALK_MS = 60_000
/** The root option that goes back: one option, offered in the root's per-turn tail, after Undo. */
export const BACK_ID = 'nav:back'
/**
 * Orca's own palette "back" (its worktree history). It stays in the map, but while Go back is offered
 * it is not a root shortcut: "go back" would otherwise pick it over the place history.
 */
/** The option's words once the walk wraps around to the newest place. */
export const BACK_TO_START = 'Back to the start: '
export const ORCA_BACK_CMD = 'cmd:worktree.history.back'

/**
 * `keys`: the map ids that show the place is still there, the place's own first. `keys[0]` is its
 * identity for the dedupe. `ws` is the workspace a tab or chat belongs to.
 */
export type Place = { keys: string[]; ws?: string; label: string; action: NavAction }
export type NavHistory = { v: 1; places: Place[]; pos: number; backAt: number | null }
/**
 * Where the person is, from Orca: the focused workspace and its active tab, and the view in front
 * (ui.readState): a Settings page, or a view such as Tasks, is where they are while it shows.
 */
export type Location = {
  workspaceId: string
  workspaceName: string
  tab?: { tabId: string; kind: string; label: string; agentSessionId: string | null }
  /** ui.readState's view: 'terminal' (a workspace), 'settings', 'tasks', ... Absent before host API 1.11. */
  view?: string
  /** The Settings page shown, when the view is 'settings'. */
  settingsPage?: string | null
}

/** A view (ui.readState's name) and the palette command that opens it. */
export type ViewCommands = Record<string, string>
/** Names for places that are not workspaces: a Settings page's or a view's label, from the map. */
export type PlaceNames = { settings: (page: string) => string; view: (view: string) => string }

const DEFAULT_NAMES: PlaceNames = {
  settings: (page) => `${page.charAt(0).toUpperCase()}${page.slice(1)} settings`,
  view: (view) => `${view.charAt(0).toUpperCase()}${view.slice(1)}`
}

/** A view such as Tasks is a place: its key is view:<name>, and its command opens it again. */
export function viewPlace(view: string, command: string, label: string): Place {
  return { keys: [`view:${view}`], label, action: { type: 'commands.run', action: command } }
}

export const emptyHistory = (): NavHistory => ({ v: 1, places: [], pos: 0, backAt: null })

/**
 * The place of a location: the Settings page or view in front when there is one, else its chat or
 * tab when Orca reports one, else its workspace.
 */
export function placeOf(loc: Location, views: ViewCommands = {}, names: PlaceNames = DEFAULT_NAMES): Place {
  if (loc.view === 'settings' && loc.settingsPage) return settingsPlace(loc.settingsPage, names.settings(loc.settingsPage))
  if (loc.view && loc.view !== 'terminal' && views[loc.view]) return viewPlace(loc.view, views[loc.view], names.view(loc.view))
  const ws = loc.workspaceId
  const t = loc.tab
  // The tab's own name says what the chat is about ("Voice mode chat"): the words people use for it.
  if (t?.kind === 'chat' && t.agentSessionId) {
    return { keys: [`chat:${t.agentSessionId}`, `ws:${ws}`], ws, label: `${loc.workspaceName} · ${t.label || 'chat'}`, action: { type: 'chat.open', workspaceId: ws, sessionId: t.agentSessionId } }
  }
  if (t) return { keys: [`tab:${t.tabId}`, `ws:${ws}`], ws, label: `${loc.workspaceName} · ${t.label || t.kind}`, action: { type: 'tabs.activate', tabId: t.tabId, workspaceId: ws } }
  return { keys: [`ws:${ws}`], ws, label: loc.workspaceName, action: { type: 'workspace.open', workspaceId: ws } }
}

export function settingsPlace(page: string, label: string): Place {
  return { keys: [`settings:${page}`], label, action: { type: 'settings.open', page } }
}

/** The ids of every place the map can reach now (a tab or chat is there while its workspace is). */
export function liveIds(map: NavMap): Set<string> {
  const out = new Set<string>()
  for (const id of leaves(map)) {
    const a = map.nodes[id]?.action
    if (!a) continue
    switch (a.type) {
      case 'workspace.open':
        out.add(`ws:${a.workspaceId}`)
        break
      case 'tabs.activate':
        out.add(`tab:${a.tabId}`)
        if (a.workspaceId) out.add(`ws:${a.workspaceId}`)
        break
      case 'chat.open':
        out.add(`chat:${a.sessionId}`)
        if (a.workspaceId) out.add(`ws:${a.workspaceId}`)
        break
      case 'project.open':
        out.add(`proj:${a.projectId}`)
        break
      case 'settings.open':
        out.add(`settings:${a.page}`)
        break
      case 'commands.run':
      case 'commands.execute': {
        // A view's command: the view is a place while the map can open it.
        const cmd = a.type === 'commands.run' ? a.action : a.command
        if (cmd.startsWith('view.')) out.add(`view:${cmd.slice('view.'.length)}`)
        break
      }
    }
  }
  return out
}

/**
 * Whether a place is still there: a set of map ids (the places it is keyed by), or a predicate
 * checked against Orca's own lists (the worker verifies tabs and workspaces before a move).
 */
export type Alive = (p: Place) => boolean
export type Live = Set<string> | Alive
const isAlive = (p: Place, live: Live): boolean => (typeof live === 'function' ? live(p) : p.keys.some((k) => live.has(k)))
/** Liveness against the navigation map: a place is there when one of its ids is a map leaf. */
export const mapAlive = (map: NavMap): Live => liveIds(map)

/** Ends a walk that has been idle for WALK_MS: what lies ahead of `pos` is forgotten. */
export function settle(h: NavHistory, now: number): NavHistory {
  if (h.backAt === null || now - h.backAt <= WALK_MS) return h
  return { ...h, places: h.places.slice(h.pos), pos: 0, backAt: null }
}

/**
 * Whether two places are the same spot seen more or less closely: the same place, or a workspace and
 * a tab or chat in it. Going back to a workspace and then hearing which tab is in front is not a move.
 */
export function samePlace(a: Place, b: Place): boolean {
  return a.keys[0] === b.keys[0] || a.keys.includes(b.keys[0]) || b.keys.includes(a.keys[0])
}

/**
 * A navigation or a location change: the new place goes on top, unless it is where the person already
 * is. The same spot seen more closely (a workspace, then its tab) replaces the place at the cursor, and
 * during a walk leaves it as it is, so the walk goes on.
 */
export function record(h: NavHistory, place: Place, now: number): NavHistory {
  const s = settle(h, now)
  const here = s.places[s.pos]
  if (here && here.keys[0] === place.keys[0]) return s
  if (here && samePlace(here, place)) {
    if (s.backAt !== null) return s
    const places = [...s.places]
    places[s.pos] = place
    return { ...s, places }
  }
  return { ...s, places: [place, ...s.places.slice(s.pos)].slice(0, HISTORY_MAX), pos: 0, backAt: null }
}

/**
 * A plain "go back": the Go back option, at once, with no question. Taken from the words, not the
 * model, since it is safe (a back move is itself undone by going back) and the model was often unsure.
 */
export function isPlainBack(utterance: string): boolean {
  const t = utterance
    .toLowerCase()
    .replace(/[.,!?]+/g, ' ')
    .replace(/\b(?:um+|uh+|okay|ok|hey|orca|please|now|just)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return /^(?:(?:go|navigate|take me|bring me|jump|step|head) )?back(?: again| one more| once more)?(?: to where i was(?: before)?| to the (?:last|previous) (?:place|one|screen))?$|^(?:go to )?(?:the )?previous (?:place|screen|location)$|^go back to where i was(?: before)?$/.test(t)
}

export type BackTarget = { index: number; place: Place; /** Past the oldest place: the newest live place again. */ wrap: boolean }

/**
 * The place "go back" goes to next: the first live place further down the stack. Past the oldest,
 * the walk wraps to the newest live place ("Back to the start"), but only with three or more live
 * places: with two, going back past the oldest would just bounce between them.
 */
export function backTarget(h: NavHistory, live: Live, now: number): BackTarget | null {
  const s = settle(h, now)
  for (let i = s.pos + 1; i < s.places.length; i++) if (isAlive(s.places[i], live)) return { index: i, place: s.places[i], wrap: false }
  const alive = s.places.map((_, i) => i).filter((i) => isAlive(s.places[i], live))
  if (alive.length < 3 || alive[0] === s.pos) return null
  return { index: alive[0], place: s.places[alive[0]], wrap: true }
}

/**
 * Walks one place back (or wraps to the start). Returns the stack after the move (no place is
 * pushed) and the place to go to. Gone places between here and the target are dropped on the way.
 */
export function goBack(h: NavHistory, live: Live, now: number): { h: NavHistory; place: Place; wrap: boolean } | null {
  const s = settle(h, now)
  const t = backTarget(s, live, now)
  if (!t) return null
  if (t.wrap) return { h: { ...s, pos: t.index, backAt: now }, place: t.place, wrap: true }
  const gone = new Set<number>()
  for (let i = s.pos + 1; i < t.index; i++) if (!isAlive(s.places[i], live)) gone.add(i)
  const places = s.places.filter((_, i) => !gone.has(i))
  return { h: { ...s, places, pos: t.index - gone.size, backAt: now }, place: t.place, wrap: false }
}

/**
 * One place forward: back towards the newest, while a walk is on (the places ahead of the cursor
 * exist only during one). Moves the cursor and pushes nothing; null when there is no place ahead.
 */
export function goForward(h: NavHistory, live: Live, now: number): { h: NavHistory; place: Place } | null {
  const s = settle(h, now)
  if (s.backAt === null) return null
  for (let i = s.pos - 1; i >= 0; i--) if (isAlive(s.places[i], live)) return { h: { ...s, pos: i, backAt: now }, place: s.places[i] }
  return null
}

/** A walk of up to `steps` places in one direction, as one move: the place reached is where the person lands. */
export type Walk = { h: NavHistory; place: Place; moved: number; wrap: boolean }
export function walk(h: NavHistory, live: Live, now: number, dir: 'back' | 'forward', steps: number): Walk | null {
  let cur = h
  let place: Place | null = null
  let wrap = false
  let moved = 0
  for (let i = 0; i < steps; i++) {
    const r = dir === 'back' ? goBack(cur, live, now) : goForward(cur, live, now)
    if (!r) break
    cur = r.h
    place = r.place
    wrap = 'wrap' in r && r.wrap === true
    moved++
  }
  return place ? { h: cur, place, moved, wrap } : null
}

/**
 * The map for this request: the back option at the root, when there is a place to go back to. It
 * takes one of the root's options (the last one goes when the root is full). Its position is set by
 * optionsFor (decide.ts): in the per-turn tail, after the stable options.
 */
export function offerBack(map: NavMap, h: NavHistory, now: number, live: Live = mapAlive(map)): NavMap {
  const t = backTarget(h, live, now)
  if (!t) return map
  return withBackOption(map, {
    id: BACK_ID,
    kind: 'action',
    label: `${t.wrap ? BACK_TO_START : 'Go back to: '}${t.place.label}`,
    hint: t.wrap ? 'the newest place: the walk has passed the oldest' : 'the place before this one; say go back again to go further back',
    action: t.place.action,
    source: 'live'
  })
}

/**
 * Puts the Go back option into the root's per-turn tail (first of the tail, the last option goes when the
 * root is full). Orca's own palette back leaves the root where it stays reachable in its group; a sole copy stays.
 */
export function withBackOption(map: NavMap, node: NavNode): NavMap {
  const max = map.budget?.maxOptions ?? DEFAULT_OPTIONS
  const root = map.nodes[map.rootId]
  const kids = (root.children ?? []).filter((c) => c !== BACK_ID)
  const withoutCmd = { ...map, nodes: { ...map.nodes, [map.rootId]: { ...root, children: kids.filter((c) => c !== ORCA_BACK_CMD) } } }
  const elsewhere = leaves(withoutCmd, map.rootId).includes(ORCA_BACK_CMD)
  const rest = kids.filter((c) => !(elsewhere && c === ORCA_BACK_CMD)).slice(0, max - 2)
  return { ...map, nodes: { ...map.nodes, [BACK_ID]: node, [map.rootId]: { ...root, children: [BACK_ID, ...rest] } } }
}
