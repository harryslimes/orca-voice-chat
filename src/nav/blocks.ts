// One decision's option list, as blocks (perf/visible-block). Every step's list is, in order:
//   (1) the root block: the root's stable children (views, groups, pins). The same at every step and turn.
//   (2) the recent block: the most recently used workspaces and projects the budget left room for (map.ts).
//       Sorted by name; it changes only when the set changes.
//   (3) the visible-now block: targets on screen right now (ui.readState, tabs.list): the Settings pages
//       while Settings is open, the focused workspace's tabs, the focused project's workspaces when the
//       sidebar is open.
//   (4) the step's own submenu, at a deeper step (its children, then "Back").
//   (5) the per-turn tail: retrieved shortcuts, a pending answer, Undo, Go back.
//   (6) "None of these", always last.
// The server's prompt cache reuses an unbroken prefix, so the request's cache_boundary_after is the
// length of blocks 1-2 (and 3 when it is unchanged since the last request). When the list is over the
// budget, the tail shrinks first, then the visible block, then the recent block, then the root block's
// least-used entries; the submenu and "None" are never dropped.
import { BACK_ID } from './history.ts'
import { CONTROL_BACK, CONTROL_NONE, type NavMap } from './map.ts'

export const ANSWER_MENU_ID = 'menu:answer'
/** The one-off beam menu (decide.ts): its children are its submenu. */
export const BEAM_ID = 'menu:beam'
/** Most workspaces the visible-now block takes from the focused project's sidebar list. */
export const VISIBLE_SIDEBAR_MAX = 8

export type Block = 'root' | 'recent' | 'visible' | 'submenu' | 'tail' | 'none'

/** The screen as the host reads it: ui.readState (view, Settings page, sidebar), the focused workspace and its tabs. */
export type Screen = {
  /** ui.readState's view: 'terminal' (a workspace), 'settings', 'tasks', ... */
  view?: string
  settingsPage?: string | null
  leftSidebarOpen?: boolean
  /** The focused workspace's id, as the map names it (ws:<id>). */
  focusedWorkspaceId?: string | null
  /** The focused workspace's tabs, in tab-bar order (tabs.list), as tab:<tabId> leaves. */
  tabIds?: string[]
  /** The focused workspace's active tab, and the chat it shows (tabs.list's active tab), when there is one: for "already there" (here.ts). */
  activeTabId?: string | null
  activeSessionId?: string | null
}

/** The tail's order: retrieved shortcuts, the pending answer, Undo, Go back. */
export const tailRank = (id: string): number => (id === BACK_ID ? 3 : id.startsWith('undo:') ? 2 : id === ANSWER_MENU_ID || id.startsWith('ans:') ? 1 : 0)
/** A tail option that is not a retrieved shortcut. */
const isControlTail = (id: string): boolean => tailRank(id) > 0

/** The targets on screen that the map offers as leaves, in a fixed order (by name within a list), without duplicates. */
export function visibleIds(map: NavMap, screen?: Screen): string[] {
  if (!screen) return []
  const out: string[] = []
  const add = (id: string) => {
    if (map.nodes[id] && map.nodes[id].kind === 'action' && !out.includes(id)) out.push(id)
  }
  const byName = (a: string, b: string) => map.nodes[a].label.localeCompare(map.nodes[b].label, 'en', { sensitivity: 'base' }) || a.localeCompare(b)
  if (screen.view === 'settings') {
    Object.keys(map.nodes)
      .filter((id) => id.startsWith('settings:'))
      .sort(byName)
      .forEach(add)
  }
  if (screen.view === 'terminal') for (const tabId of screen.tabIds ?? []) add(`tab:${tabId}`)
  if (screen.leftSidebarOpen && screen.focusedWorkspaceId) {
    const project = map.nodes[`ws:${screen.focusedWorkspaceId}`]?.project
    if (project) {
      Object.keys(map.nodes)
        .filter((id) => id.startsWith('ws:') && map.nodes[id].project === project)
        .sort(byName)
        .slice(0, VISIBLE_SIDEBAR_MAX)
        .forEach(add)
    }
  }
  return out
}

export type Blocks = { root: string[]; recent: string[]; visible: string[]; submenu: string[]; tail: string[] }

/** The blocks for one menu's list before the budget: no duplicates across blocks 1-3 (the submenu keeps all of its own). */
export function blocksFor(map: NavMap, menuId: string, depth: number, screen?: Screen): Blocks {
  const kids = (map.nodes[map.rootId]?.children ?? []).filter((id) => map.nodes[id])
  const stable = map.stable ? new Set(map.stable) : null
  const recentSet = new Set(map.recent ?? [])
  const root = stable ? kids.filter((id) => stable.has(id)) : kids.filter((id) => !recentSet.has(id))
  const recent = kids.filter((id) => recentSet.has(id))
  const tail = stable ? kids.filter((id) => !stable.has(id) && !recentSet.has(id)).sort((a, b) => tailRank(a) - tailRank(b)) : []

  let submenu: string[] = []
  if (menuId !== map.rootId) {
    submenu = (map.nodes[menuId]?.children ?? []).filter((id) => map.nodes[id])
    if (depth > 0) submenu = [...submenu, CONTROL_BACK]
  }
  const taken = new Set([...root, ...recent, ...submenu])
  const visible = visibleIds(map, screen).filter((id) => !taken.has(id))
  for (const id of visible) taken.add(id)
  return { root, recent, visible, submenu, tail: tail.filter((id) => !taken.has(id) || isControlTail(id)) }
}

/** The least-weighted id in `xs` (the later one on a tie), or -1. */
function leastUsed(xs: string[], weight: (id: string) => number): number {
  let best = -1
  for (let i = 0; i < xs.length; i++) if (best < 0 || weight(xs[i]) <= weight(xs[best])) best = i
  return best
}

/**
 * Fits a list into the budget: the tail first (its shortcuts, lowest-ranked first, then its controls
 * from the end), then the visible block from its end, then the recent block and the root block by usage.
 * The submenu and "None" are never dropped. A map without a budget is not fitted.
 */
export function fitBlocks(b: Blocks, maxOptions: number | undefined, weight: (id: string) => number): Blocks {
  const out: Blocks = { root: [...b.root], recent: [...b.recent], visible: [...b.visible], submenu: [...b.submenu], tail: [...b.tail] }
  if (maxOptions === undefined) return out
  const total = () => out.root.length + out.recent.length + out.visible.length + out.submenu.length + out.tail.length + 1
  while (total() > maxOptions) {
    const shortcut = out.tail.map((id) => !isControlTail(id)).lastIndexOf(true)
    if (shortcut >= 0) out.tail.splice(shortcut, 1)
    else if (out.tail.length) out.tail.pop()
    else if (out.visible.length) out.visible.pop()
    else if (out.recent.length) out.recent.splice(leastUsed(out.recent, weight), 1)
    else if (out.root.length) out.root.splice(leastUsed(out.root, weight), 1)
    else break
  }
  return out
}

export type Slot = { id: string; block: Block }

/** The blocks in order, then None. */
export function slotsOf(b: Blocks): Slot[] {
  return [
    ...b.root.map((id) => ({ id, block: 'root' as const })),
    ...b.recent.map((id) => ({ id, block: 'recent' as const })),
    ...b.visible.map((id) => ({ id, block: 'visible' as const })),
    ...b.submenu.map((id) => ({ id, block: 'submenu' as const })),
    ...b.tail.map((id) => ({ id, block: 'tail' as const })),
    { id: CONTROL_NONE, block: 'none' }
  ]
}

export { CONTROL_NONE }
