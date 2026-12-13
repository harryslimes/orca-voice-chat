// The undo journal: before an undoable action runs, its inverse is recorded, so "undo that" can put
// the state back. Kept in plugin storage (key `navundo`), newest first, at most JOURNAL_LIMIT entries.
// Pure: the worker does the reads and the commands; this file decides what they are.
//
// "Repeated undo within 60 seconds walks further back": an undo pops the newest entry, so the next
// undo is the one before it. `walkAt` records when the last undo ran, so a reply can say so.
import type { NavMap, NavNode } from './map.ts'
import { DEFAULT_OPTIONS, leaves } from './map.ts'
import { BACK_ID } from './history.ts'

export const UNDO_KEY = 'navundo'
export const JOURNAL_LIMIT = 20
export const WALK_MS = 60_000

/** Sidebar state from host API 1.11's ui.readState: what the sidebar undo needs. */
export type SidebarState = { leftSidebarOpen: boolean; rightSidebarOpen: boolean; rightSidebarTab: string | null }

/** How to reverse one change: run a command (a toggle reverses by running itself again), or put the sidebar state back. */
export type Inverse = { kind: 'command'; command: string } | { kind: 'sidebar'; command: string; prior: SidebarState }

export type JournalEntry = {
  id: string
  /** What the change was, for the root option: "Undo: close Voice mode chat". */
  what: string
  at: number
  inverse: Inverse
}

export type Journal = { v: 1; entries: JournalEntry[]; walkAt: number | null }

export const emptyJournal = (): Journal => ({ v: 1, entries: [], walkAt: null })

/** A new change on top; the oldest falls off past the limit. Returns a new journal. */
export function record(j: Journal, entry: JournalEntry): Journal {
  return { ...j, entries: [entry, ...j.entries].slice(0, JOURNAL_LIMIT) }
}

/** The change an undo would reverse now, or null. */
export const topEntry = (j: Journal): JournalEntry | null => j.entries[0] ?? null

/** The entry was reversed: pop it, and note when, for the walk window. */
export function popUndo(j: Journal, now: number): Journal {
  return { ...j, entries: j.entries.slice(1), walkAt: now }
}

/** True when this undo follows another within the window: it walks further back. */
export const isWalk = (j: Journal, now: number): boolean => j.walkAt !== null && now - j.walkAt <= WALK_MS

/** The root option's words: "Undo: close Voice mode chat". */
export const undoLabel = (e: JournalEntry): string => `Undo: ${e.what}`

const RIGHT_TAB: Record<string, string> = {
  'sidebar.explorer.toggle': 'explorer',
  'sidebar.search.toggle': 'search',
  'sidebar.sourceControl.toggle': 'source-control',
  'sidebar.checks.toggle': 'checks',
  'sidebar.ports.toggle': 'ports',
  // The right-sidebar panels (feat/more-actions): each shows its tab, so "already open" can be said.
  'sidebar.panel.vault': 'vault',
  'sidebar.panel.workspaces': 'workspaces',
  'sidebar.panel.prChecks': 'pr-checks',
  'sidebar.panel.botActivity': 'bot-activity',
  'sidebar.panel.botAutomations': 'bot-automations',
  'sidebar.panel.botConnectors': 'bot-connectors',
  'sidebar.panel.botChats': 'bot-chats',
  'sidebar.panel.botPeople': 'bot-people'
}
export { RIGHT_TAB }
const TAB_COMMAND: Record<string, string> = Object.fromEntries(Object.entries(RIGHT_TAB).map(([command, tab]) => [tab, command]))

/**
 * The commands that put the sidebars back the way `prior` had them, given `now`. Empty when nothing
 * the command changed is different. A right-sidebar tab's own toggle shows that tab rather than
 * closing the sidebar (see worker.ts runCommand), so that is how a closed or changed tab comes back.
 */
export function sidebarUndo(prior: SidebarState, now: SidebarState): string[] {
  const out: string[] = []
  if (prior.leftSidebarOpen !== now.leftSidebarOpen) out.push('sidebar.left.toggle')
  if (!prior.rightSidebarOpen) {
    if (now.rightSidebarOpen) out.push('sidebar.right.toggle')
  } else if (!now.rightSidebarOpen || now.rightSidebarTab !== prior.rightSidebarTab) {
    const tab = prior.rightSidebarTab ? TAB_COMMAND[prior.rightSidebarTab] : undefined
    out.push(tab ?? 'sidebar.right.toggle')
  }
  return out
}

/**
 * The root option, offered in the root's per-turn tail (optionsFor puts it after the shortcuts and
 * the pending answer, before Go back). The root keeps its budget: one more option, so a pinned leaf
 * that is also reachable inside a group steps aside. Returns the map unchanged when nothing can step aside.
 */
export function withUndo(map: NavMap, entry: JournalEntry): NavMap {
  const id = `undo:${entry.id}`
  const root = map.nodes[map.rootId]
  const cap = map.budget?.maxOptions ?? DEFAULT_OPTIONS
  const node: NavNode = { id, kind: 'action', label: undoLabel(entry), hint: 'reverse the last change', action: { type: 'undo' }, source: 'live' }
  const nodes: Record<string, NavNode> = { ...map.nodes, [id]: node }
  const children = (root.children ?? []).filter((c) => c !== id)
  // Leaves a sub-menu also offers: a root leaf among them is a pin, and can step aside.
  const inGroups = new Set<string>()
  for (const c of children) if (nodes[c]?.kind === 'menu') for (const l of leaves({ ...map, nodes }, c)) inGroups.add(l)
  const kept = [...children]
  // One more option (undo) and the "None" control: the room is cap - 1 children for the root.
  while (kept.length + 2 > cap) {
    let i = kept.length - 1
    while (i >= 0 && !(nodes[kept[i]]?.kind === 'action' && inGroups.has(kept[i]))) i--
    if (i < 0) return map
    kept.splice(i, 1)
  }
  // Go back (history.ts) stays in the tail after Undo; optionsFor orders the tail.
  const back = kept.indexOf(BACK_ID)
  if (back >= 0) kept.splice(back, 1)
  nodes[map.rootId] = { ...root, children: back >= 0 ? [BACK_ID, id, ...kept] : [id, ...kept] }
  return { ...map, nodes }
}
