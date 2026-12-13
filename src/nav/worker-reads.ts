// The worker's reads around a turn: the focused chat's pending prompt, the turn state (journal and pending
// question), what is on screen, the sidebars, and how an undoable command is reversed. Split out of worker.ts.
import type { OrcaWorkerApi } from 'orca/worker'
import type { NavAction, NavNode, NavPrompt } from './map.ts'
import type { Pending } from './confirm.ts'
import { orcaCommandOf, riskOf } from './risk.ts'
import type { TurnState } from './turn.ts'
import type { Screen } from './blocks.ts'
import { emptyJournal, sidebarUndo, UNDO_KEY, type Inverse, type Journal, type JournalEntry, type SidebarState } from './undo.ts'

/** The confirmation waiting for a yes or no (confirm.ts), or null. The journal is UNDO_KEY (undo.ts). */
const PENDING_KEY = 'navpending'

let orca: OrcaWorkerApi
export function initReads(api: OrcaWorkerApi): void {
  orca = api
}

/** Plain JSON only: the host refuses the undefined fields a value may carry. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const lowerFirst = (s: string): string => `${s.charAt(0).toLowerCase()}${s.slice(1)}`

/**
 * How long a turn waits for the focused chat's pending prompt. Orca's agent.pendingPrompt waits up to
 * 5 s for a chat that this desktop has not loaded (a chat on a paired server, read through the local
 * host), and every turn used to wait that long: the turn goes on without the answer leaf instead.
 */
const PENDING_PROMPT_MS = 400
/** For a chat whose pending prompt was not read in time before. */
const PENDING_PROMPT_SLOW_MS = 60
const unloadedChats = new Set<string>()

/** Resolves to `fallback` when `p` takes longer than `ms`; `onLate` says so. */
export function within<T>(p: Promise<T>, ms: number, fallback: T, onLate?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      onLate?.()
      resolve(fallback)
    }, ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/**
 * Whether approvals can be answered by voice: the host has agent.respond, and the plugin holds agent:respond,
 * which Orca Dev's fix/critical host gates agent.pendingPrompt and agent.respond on. The manifest does not ask
 * for it: stock Orca does not know the capability and would refuse the whole plugin. So approvals are off
 * until Orca offers an optional grant. Feature-detected from the granted capabilities; a host that does not
 * list them re-checks the call itself.
 */
export function canRespond(): boolean {
  if (!orca.host.has('agent.respond' as never)) return false
  const granted = (orca as { grantedCapabilities?: readonly string[] }).grantedCapabilities
  return !granted || granted.includes('agent:respond')
}

/** The approval or question the agent in the focused chat is waiting on, if any (live, per request). */
export async function pendingAnswer(): Promise<{ orcaSessionId: string; chat: string; prompt: NavPrompt } | null> {
  if (!orca.host.has('agent.pendingPrompt') || !canRespond()) return null
  try {
    const tabs = await orca.host.call('tabs.list')
    const active = tabs.tabs.find((t) => t.active && t.kind === 'chat' && t.agentSessionId)
    if (!active?.agentSessionId) return null
    const id = active.agentSessionId
    const read = orca.host.call('agent.pendingPrompt', { orcaSessionId: id }).then(
      (r) => {
        unloadedChats.delete(id)
        return r
      },
      () => ({ pending: null })
    )
    // A chat that did not answer last time is given a moment only; the read still runs, and a chat
    // that loads answers again.
    const wait = unloadedChats.has(id) ? PENDING_PROMPT_SLOW_MS : PENDING_PROMPT_MS
    const { pending } = await within(read, wait, { pending: null }, () => {
      if (!unloadedChats.has(id)) orca.log(`pending prompt of chat "${active.label}" not read in ${wait} ms (a chat this desktop has not loaded): no answer offered`)
      unloadedChats.add(id)
    })
    return pending ? { orcaSessionId: active.agentSessionId, chat: active.label, prompt: pending } : null
  } catch {
    return null
  }
}

export async function readState(): Promise<TurnState> {
  const journal = (await orca.storage.get(UNDO_KEY).catch(() => null)) as Journal | null
  const pending = (await orca.storage.get(PENDING_KEY).catch(() => null)) as Pending | null
  return { journal: journal?.entries ? journal : emptyJournal(), pending: pending ?? null }
}

export async function writeState(s: TurnState): Promise<void> {
  await orca.storage.set(UNDO_KEY, plain(s.journal))
  await orca.storage.set(PENDING_KEY, plain(s.pending))
}

/** What is on screen now (blocks.ts): the view and Settings page, the sidebar, the focused workspace and its tabs. */
export async function readScreen(): Promise<Screen> {
  const [ui, ctx, tabs] = await Promise.all([
    orca.host.has('ui.readState') ? orca.host.call('ui.readState').catch(() => null) : null,
    orca.host.call('workspace.readContext').catch(() => null),
    orca.host.has('tabs.list') ? orca.host.call('tabs.list').catch(() => null) : null
  ])
  const active = tabs?.tabs.find((t) => t.active)
  return {
    view: ui?.view,
    settingsPage: ui?.settingsPage ?? null,
    leftSidebarOpen: ui?.leftSidebarOpen,
    focusedWorkspaceId: ctx?.workspaceId ?? null,
    tabIds: tabs?.tabs.map((t) => t.tabId),
    activeTabId: active?.tabId ?? null,
    activeSessionId: active?.agentSessionId ?? null
  }
}

/** The blocks 1-3 of the last decision request, so the next one's boundary can cover the visible block when unchanged. */
export const wireSeen: { prefix?: string } = {}

/** The sidebars, as ui.readState says them now; null where the host can't say (before host API 1.11). */
export async function readSidebar(): Promise<SidebarState | null> {
  if (!orca.host.has('ui.readState')) return null
  try {
    const ui = await orca.host.call('ui.readState')
    return { leftSidebarOpen: ui.leftSidebarOpen, rightSidebarOpen: ui.rightSidebarOpen, rightSidebarTab: ui.rightSidebarTab }
  } catch {
    return null
  }
}

/**
 * Before an undoable command runs: how to reverse it, and what it was. Null when the command is not
 * undoable. A sidebar change keeps the sidebar state from before, so the undo puts back only what
 * the command changed.
 */
export async function inverseFor(node: NavNode, a: NavAction): Promise<{ what: string; inverse: Inverse; prior?: SidebarState } | null> {
  const id = orcaCommandOf(a)
  const r = riskOf(a)
  if (id === null || r.risk !== 'undoable') return null
  let what = lowerFirst(node.label)
  if (id === 'tab.close') {
    const tabs = await orca.host.call('tabs.list').catch(() => null)
    const active = tabs?.tabs.find((t) => t.active)
    if (active) what = `close ${active.label}`
  }
  if (r.sidebar) {
    const prior = await readSidebar()
    if (prior) return { what, inverse: { kind: 'sidebar', command: id, prior }, prior }
  }
  const reverse = r.reverse
  // A toggle reverses by running again; a command names its reverse.
  const command = reverse === 'self' || reverse === undefined ? id : reverse.command
  return { what, inverse: { kind: 'command', command } }
}

/** Puts a journaled change back. Returns the commands run (none: it already was as it had been). */
export async function reverse(e: JournalEntry): Promise<string[]> {
  const inv = e.inverse
  if (inv.kind === 'command') {
    await orca.host.call('commands.run', { action: inv.command as never })
    return [inv.command]
  }
  const now = await readSidebar()
  const cmds = now ? sidebarUndo(inv.prior, now) : []
  for (const c of cmds) await orca.host.call('commands.run', { action: c as never })
  return cmds
}

