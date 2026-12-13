// One turn, decided: a pending confirmation is answered (yes runs it, anything else cancels it);
// otherwise the utterance is navigated, with the newest undo offered at the root, and the pick is
// run at once, or held for a yes when it is irreversible or unsure. Pure: the caller performs the
// plan (worker.ts) and stores the new state. Offline evaluation uses it too (eval/confirm-undo.ts).
import { navigate, type DecisionConfig, type DecisionRequest, type DecisionResponse, type Outcome } from './decide.ts'
import type { Screen } from './blocks.ts'
import { classifyTurn, isOpen, openPending, type AnswerInfo, type Pending } from './confirm.ts'
import type { NavMap, NavNode } from './map.ts'
import { riskOf, type Risk } from './risk.ts'
import { historyCommand, type HistoryCommand } from './steps.ts'
import { shortcutFor } from './shortcut.ts'
import { answerOf, isNewRequest } from './confirm-words.ts'
import { wordsFirst } from './host-actions.ts'
import { newWorkspaceIntent, newWorkspaceNode } from './new-workspace.ts'
import { alreadyHere } from './here.ts'
import type { Retriever } from './retrieve.ts'
import { emptyJournal, topEntry, withUndo, type Journal } from './undo.ts'

export type TurnState = { pending: Pending | null; journal: Journal }
export const emptyState = (): TurnState => ({ pending: null, journal: emptyJournal() })

export type Plan =
  /** Nothing to do: a "none", or an error. */
  | { kind: 'none'; outcome: Outcome; state: TurnState }
  /** Perform `node`: a navigation or an action, or an undo (its action type is 'undo'). `dry`: say it, don't do it. */
  | { kind: 'act'; node: NavNode; outcome: Outcome; dry: boolean; confirmed: Pending | null; state: TurnState }
  /** Ask first: say `pending.question`, and wait for the next turn. */
  | { kind: 'confirm'; outcome: Outcome; pending: Pending; state: TurnState }
  /** A pending confirmation is dropped, and "Cancelled" is said. */
  | { kind: 'cancel'; why: 'timeout' | 'declined' | 'other'; state: TurnState }
  /** "Go back", "go forward", "back two steps": a walk of the history (history.ts), done by the worker. */
  | { kind: 'history'; cmd: HistoryCommand; dry: boolean; state: TurnState }
  /** The place asked for is the one on screen: nothing moves ("Already there"). */
  | { kind: 'here'; node: NavNode; outcome: Outcome; state: TurnState }
  /** Something to say and nothing to do: "I can't do that by voice yet" (host-actions.ts). */
  | { kind: 'say'; text: string; state: TurnState }
  /** Several places answer to the words ("home chat" with several bots): ask which. */
  | { kind: 'choose'; question: string; choices: string[]; state: TurnState }

export type TurnInput = {
  /** The map with any pending agent prompt already offered (withAnswer). */
  map: NavMap
  /** The approval the agent is waiting on, for the readback ("Approve ... in <chat>?"). */
  answer?: AnswerInfo
  utterance: string
  now: number
  state: TurnState
  cfg: DecisionConfig
  ask: (req: DecisionRequest) => Promise<DecisionResponse>
  retriever?: Retriever
  beamBelow?: number
  /** What is on screen now (blocks.ts): the visible-now block, and where the person is (here.ts). */
  screen?: Screen
  /** The blocks 1-3 of the previous request on this connection (decide.ts navigate). */
  seen?: { prefix?: string }
  /** Picks whose confidence is below this ask first. 0: off. */
  confirmBelow: number
  dryRun?: boolean
  /** When the question is asked: the window starts then, after the decision, not when the turn arrived. */
  clock?: () => number
  /** Whether the host has a method (orca.host.has): the project, theme and panel actions feature-detect it. */
  hostHas?: (method: string) => boolean
}

/** A safe move is taken without asking when its pick is at least this likely ... */
export const LEAD_FLOOR = 0.25
/** ... and this many times as likely as the likeliest option that goes somewhere else. */
export const LEAD_RATIO = 2.5

/**
 * Whether a pick needs a yes first: an irreversible action always does; otherwise a pick below
 * `confirmBelow` does, unless it clearly leads (isUnsure). Undoable and safe moves are judged alike.
 */
export function asksFirst(steps: { confidence?: number; placeConfidence?: number; runnerUp?: number }[], risk: Risk, confirmBelow: number): boolean {
  return risk === 'irreversible' || (confirmBelow > 0 && isUnsure(steps, confirmBelow, true))
}

/**
 * Whether a pick is unsure enough to ask first: a step below `confirmBelow`. For a safe move (`clearLead`),
 * a step whose pick clearly leads every other place is sure too: "Open the voice chat workspace" splits
 * its probability between the project, its workspaces and "None of these", but no other place comes close.
 */
export function isUnsure(steps: { confidence?: number; placeConfidence?: number; runnerUp?: number }[], confirmBelow: number, clearLead = false): boolean {
  return steps.some((s) => {
    const c = minConfidence([s])
    if (c === undefined || c >= confirmBelow) return false
    return !(clearLead && typeof s.runnerUp === 'number' && c >= LEAD_FLOOR && c >= LEAD_RATIO * s.runnerUp)
  })
}

/** The lowest confidence over the steps that report one (a server with probabilities), else undefined. */
export function minConfidence(steps: { confidence?: number; placeConfidence?: number }[]): number | undefined {
  // A step torn between a project and its own workspaces is as sure as the project's total.
  const xs = steps.map((s) => (typeof s.placeConfidence === 'number' ? Math.max(s.placeConfidence, s.confidence ?? 0) : s.confidence)).filter((x): x is number => typeof x === 'number')
  return xs.length ? Math.min(...xs) : undefined
}

export async function planTurn(t: TurnInput): Promise<Plan> {
  const { state } = t
  // A confirmation is waiting, and a dry run leaves it alone.
  let st = state
  if (state.pending && !t.dryRun) {
    const p = state.pending
    const cleared = { ...state, pending: null }
    // "confirm", "yes", "go ahead" / "cancel", "no", "stop": the words answer it, with no model (confirm-words.ts).
    const said = answerOf(t.utterance)
    // A new request said instead of an answer ("go back", "open settings") drops the question and runs:
    // it used to be spent as a "no", so the request worked only when said again.
    const request = said === null && (historyCommand(t.utterance) !== null || shortcutFor(t.map, t.utterance) !== null || isNewRequest(t.utterance))
    if (!request) {
      if (!isOpen(p, t.now)) return { kind: 'cancel', why: 'timeout', state: cleared }
      const verdict = said ?? (await classifyTurn(t.cfg, p, t.utterance, t.ask))
      if (verdict === 'yes') {
        const node: NavNode = { id: p.nodeId, kind: 'action', label: p.label, action: p.action, source: 'live' }
        const outcome: Outcome = { result: 'action', nodeId: p.nodeId, steps: [], totalMs: 0 }
        return { kind: 'act', node, outcome, dry: false, confirmed: p, state: cleared }
      }
      return { kind: 'cancel', why: verdict === 'no' ? 'declined' : 'other', state: cleared }
    }
    st = cleared
  }
  return planRequest(t, st)
}

/** "collapse X", "hide project X", "remove project X", "change theme to light", "open voice nav in the sidebar". */
function actionByWords(t: TurnInput, state: TurnState): Plan | null {
  const create = newWorkspaceIntent(t.utterance)
  const found = (create ? newWorkspaceNode(t.map, create, t.now, t.screen?.focusedWorkspaceId) : null) ?? wordsFirst(t.map, t.utterance, t.hostHas ?? (() => false))
  if (!found) return null
  if ('cannot' in found) return { kind: 'say', text: found.cannot, state }
  const node = found.node
  const outcome: Outcome = { result: 'action', nodeId: node.id, steps: [], totalMs: 0 }
  if (!t.dryRun && riskOf(node.action!).risk === 'irreversible') {
    const pending = openPending(node, 'irreversible', 'irreversible', t.clock ? t.clock() : t.now, t.answer)
    return { kind: 'confirm', outcome, pending, state: { ...state, pending } }
  }
  return { kind: 'act', node, outcome, dry: !!t.dryRun, confirmed: null, state }
}

/** A turn with no question waiting (or one dropped for a new request): the words, then the model. */
async function planRequest(t: TurnInput, state: TurnState): Promise<Plan> {
  // "Go back", "go forward", "back two steps": from the words, never the model (steps.ts).
  const cmd = historyCommand(t.utterance)
  if (cmd) return { kind: 'history', cmd, dry: !!t.dryRun, state }

  // An action on a project, the theme, the Voice panel, a sidebar command: by the words, never a place.
  const words = actionByWords(t, state)
  if (words) return words

  // What the words name for certain: a home chat, a new chat in a workspace, a place named exactly (shortcut.ts).
  const sc = shortcutFor(t.map, t.utterance)
  if (sc?.kind === 'choose') return { kind: 'choose', question: sc.question, choices: sc.choices, state }
  if (sc?.kind === 'node') {
    const outcome: Outcome = { result: 'action', nodeId: sc.node.id, steps: [], totalMs: 0 }
    if (alreadyHere(sc.node.action!, t.screen)) return { kind: 'here', node: sc.node, outcome, state }
    // A named irreversible command (force reload, check for updates) asks first, as the model's pick would.
    if (!t.dryRun && riskOf(sc.node.action!).risk === 'irreversible') {
      const pending = openPending(sc.node, 'irreversible', 'irreversible', t.clock ? t.clock() : t.now, t.answer)
      return { kind: 'confirm', outcome, pending, state: { ...state, pending } }
    }
    return { kind: 'act', node: sc.node, outcome, dry: !!t.dryRun, confirmed: null, state }
  }

  // The newest undo is offered at the root, so "undo that" is one step.
  const top = topEntry(state.journal)
  const m = top ? withUndo(t.map, top) : t.map
  const outcome = await navigate(m, t.utterance, t.ask, t.cfg, { retriever: t.retriever, beamBelow: t.beamBelow, screen: t.screen, seen: t.seen })
  if (outcome.result !== 'action' || !outcome.nodeId) return { kind: 'none', outcome, state }
  const node = m.nodes[outcome.nodeId]
  if (!node?.action) return { kind: 'none', outcome, state }
  if (t.dryRun) return { kind: 'act', node, outcome, dry: true, confirmed: null, state }
  if (alreadyHere(node.action, t.screen)) return { kind: 'here', node, outcome, state }

  const risk = riskOf(node.action).risk
  if (risk === 'irreversible' || asksFirst(outcome.steps, risk, t.confirmBelow)) {
    const pending = openPending(node, risk, risk === 'irreversible' ? 'irreversible' : 'unsure', t.clock ? t.clock() : t.now, t.answer)
    return { kind: 'confirm', outcome, pending, state: { ...state, pending } }
  }
  return { kind: 'act', node, outcome, dry: false, confirmed: null, state }
}
