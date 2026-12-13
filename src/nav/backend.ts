// Where "go back" and "go forward" are done. Orca's app history (host API 1.11+, feat/plugin-history:
// navigation.back, navigation.forward, navigation.history) is used when the host has all three: the same
// history as the titlebar arrows. Without it, navigation keeps its own stack of places (history.ts) as the
// fallback. The switch is appHistoryUsable(), feature-detected on the host, so an older Orca uses the stack.
import type { NavMap, NavNode } from './map.ts'
import { withBackOption, BACK_ID } from './history.ts'

export const APP_HISTORY = { back: 'navigation.back', forward: 'navigation.forward', history: 'navigation.history' } as const

/** navigation.history(): the app's entries, oldest first; `index` is the current one (-1 when empty). */
export type AppEntry = { kind: 'workspace' | 'page'; label: string; available: boolean; workspaceId?: string | null; page?: string }
export type AppHistory = { entries: AppEntry[]; index: number; canGoBack: boolean; canGoForward: boolean }
/** navigation.back / navigation.forward: how many steps were taken (0: nothing that way), and the history after. */
export type AppWalk = { moved: number; history: AppHistory }

export function appHistoryUsable(has: (method: string) => boolean): boolean {
  return has(APP_HISTORY.back) && has(APP_HISTORY.forward) && has(APP_HISTORY.history)
}

/**
 * The Go back option from the app's history: the entry before the current one, by its label. Null when
 * the app can't go back. Its action is Orca's own back command: a turn that picks it goes through
 * navigation.back (worker.ts walkHistory), not through this action.
 */
export function offerAppBack(map: NavMap, h: AppHistory): NavMap {
  const prev = h.canGoBack && h.index > 0 ? h.entries[h.index - 1] : undefined
  if (!prev) return map
  const node: NavNode = {
    id: BACK_ID,
    kind: 'action',
    label: `Go back to: ${prev.label}`,
    hint: 'the place before this one, as the back arrow goes; say go back again to go further back',
    action: { type: 'commands.run', action: 'worktree.history.back' },
    source: 'live'
  }
  return withBackOption(map, node)
}
