// Doing what a turn decided: a history walk, an undo, or a map node (perform), with the undo journal,
// usage and "open without chat" around it. Split out of go.ts; `result` and the turn state are updated in place.
import type { OrcaWorkerApi } from 'orca/worker'
import { BACK_ID } from './history.ts'
import type { NavAction, NavMap, NavNode } from './map.ts'
import type { GoResult } from './protocol.ts'
import type { HistoryCommand } from './steps.ts'
import { openChatMode } from './open-chat.ts'
import { afterOpen, Blocked, perform, saidByCommand } from './worker-perform.ts'
import { inverseFor, readSidebar, reverse } from './worker-reads.ts'
import { noteNav, walkHistory } from './worker-history.ts'
import { riskOf } from './risk.ts'
import type { TurnState } from './turn.ts'
import { isWalk, popUndo, record, sidebarUndo, topEntry, undoLabel } from './undo.ts'
import { noteUse } from './engine.ts'

let orca: OrcaWorkerApi
export function initAct(api: OrcaWorkerApi): void {
  orca = api
}

/** 'place': the person is now somewhere (a workspace, chat, project); 'action': something was done. */
export const doneKindOf = (a: NavAction): 'place' | 'action' =>
  ['workspace.open', 'chat.open', 'tabs.activate', 'project.open', 'settings.open'].includes(a.type) || (a.type === 'commands.run' && a.action === 'app.settings') ? 'place' : 'action'

const failed = (result: GoResult, err: unknown, what = 'navigation'): void => {
  if (err instanceof Blocked) result.blocked = err.message
  else {
    result.result = 'error'
    result.error = `${what} failed: ${err instanceof Error ? err.message : String(err)}`
  }
}

/** Go back or forward by the words: no model, and nothing is pushed (history.ts). */
export async function walkTurn(base: NavMap, cmd: HistoryCommand, result: GoResult): Promise<void> {
  try {
    const w = await walkHistory(base, cmd)
    if (!w) {
      result.result = 'none'
      result.spoken = cmd.dir === 'back' ? 'Nothing to go back to' : 'Nothing to go forward to'
    } else {
      result.performed = w.performed
      result.label = w.label
    }
  } catch (err) {
    failed(result, err)
  }
}

export type ActTurn = { base: NavMap; node: NavNode; said: string; now: number; state: TurnState; openChat: string; confirmed: boolean }

/** Runs the picked node. Returns the turn state to save (the journal, or a question "Start a chat there?"). */
export async function actTurn(t: ActTurn, result: GoResult): Promise<TurnState> {
  const { node, now } = t
  const action = node.action!
  let next = t.state
  if (node.id === BACK_ID) {
    // The model picked Go back (its option at the root): the same walk as a plain "go back".
    await walkTurn(t.base, { dir: 'back', steps: 1 }, result)
    // A confirmed Go back: say the place, not the option's "Go back to: ..." label.
    if (t.confirmed && result.performed) result.spoken = `Now in ${result.label}`
  } else if (action.type === 'undo') {
    const top = topEntry(t.state.journal)
    if (!top) {
      result.result = 'error'
      result.error = 'nothing to undo'
    } else {
      try {
        const cmds = await reverse(top)
        next = { ...next, journal: popUndo(next.journal, now) }
        result.undone = { what: top.what, walked: isWalk(t.state.journal, now) }
        result.spoken = cmds.length ? `Undone: ${top.what}` : `Already as it was: ${top.what}`
        result.label = undoLabel(top)
      } catch (err) {
        failed(result, err, 'undo')
      }
    }
  } else {
    next = await performNode(t, action, result, next)
  }
  return next
}

/** A place on another server that was not reached (or a dry run): said as blocked, not as an error. */
export function blockedElsewhere(action: NavAction, result: GoResult): void {
  if (!result.performed && !result.blocked && (action.type === 'workspace.open' || action.type === 'chat.open') && action.elsewhere) {
    result.blocked = `It's on the ${action.server ?? 'other'} server, not the one on screen.`
  }
}

async function performNode(t: ActTurn, action: NavAction, result: GoResult, state: TurnState): Promise<TurnState> {
  const { node, now } = t
  let next = state
  // Undoable: its inverse is recorded before the command runs.
  const inv = riskOf(action).risk === 'undoable' ? await inverseFor(node, action) : null
  try {
    result.performed = await perform(action, t.said)
  } catch (err) {
    failed(result, err)
  }
  if (!result.performed) return next
  if ((action.type === 'commands.execute' || action.type === 'host.call' || action.type === 'voice.control') && saidByCommand()) result.spoken = saidByCommand()!
  if (action.type === 'agent.launch') result.spoken = `Started a new chat in ${node.label.replace(/^New chat in /, '')}`
  if (action.type === 'workspace.create') result.spoken = saidByCommand() ?? `Created workspace ${action.name} in ${action.project}, with a Claude chat`
  await noteUse(node.id)
  await noteNav(node)
  if (inv) {
    // A sidebar that was already as the command leaves it is no change: nothing to undo.
    const changed = !inv.prior || sidebarUndo(inv.prior, (await readSidebar()) ?? inv.prior).length > 0
    if (changed) next = { ...next, journal: record(next.journal, { id: `u${now}`, what: inv.what, at: now, inverse: inv.inverse }) }
  }
  // A workspace with no chat: just open it (the default), or offer / start a chat (afterOpen).
  if (action.type === 'workspace.open' && !action.elsewhere) {
    const offer = await afterOpen(action.workspaceId, node.label, openChatMode(t.openChat), now).catch((err) => {
      orca.log(`open without chat: ${err instanceof Error ? err.message : String(err)}`)
      return null
    })
    if (offer) {
      result.spoken = offer.spoken
      if (offer.pending) next = { ...next, pending: offer.pending }
    }
  }
  if (action.type === 'chat.open' && !orca.host.has('agent.open')) result.note = "Opened its workspace. Orca doesn't let plugins bring a chat tab to the front, so pick the chat tab there."
  return next
}
