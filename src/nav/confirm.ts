// Confirmation: an irreversible action, or a pick below the confidence threshold, does not run at
// once. Navigation says what it understood ("Confirm: run check for updates?") and keeps the action
// pending for CONFIRM_MS. The next turn answers it: "confirm", "yes", "go ahead" or "cancel", "no",
// "stop" by the words (confirm-words.ts), anything else by the decision model's yes or no. Yes runs it;
// no, or a turn after the window, cancels it ("Cancelled"). A new request said instead runs (turn.ts).
import type { DecisionAnswer, DecisionConfig, DecisionRequest } from './decide.ts'
import type { NavAction, NavNode } from './map.ts'
import type { Risk } from './risk.ts'

/** The window for the next turn: the reply's `pending.expiresInMs`, and voice-chat's arm time. */
export const CONFIRM_MS = 8000
/** Picks below this confidence (when the server gives one) ask first. 0 turns the rule off. */
export const CONFIRM_BELOW_DEFAULT = 0.6

export type Pending = {
  id: string
  /** The turn it was asked in, and when the window closes (inclusive). */
  at: number
  expiresAt: number
  /** Read back to the person, and the words for a yes: "Approve \"Run npm test\" in Voice mode chat?". */
  question: string
  /** What is said after a yes: "Approved \"Run npm test\" in Voice mode chat". */
  done: string
  nodeId: string
  label: string
  action: NavAction
  risk: Risk
  why: 'irreversible' | 'unsure'
}

export type Verdict = 'yes' | 'no'

/** The approval a pending answer is for: its title and the chat it is in. */
export type AnswerInfo = { title: string; chat: string }

const YES_NO_INSTRUCTIONS =
  'A navigation request is waiting for the person to confirm. Their next words are in <said>. ' +
  'Pick "yes" only when they agree to the question asked. Pick "no" when they decline, cancel, or say anything else.'

/** The probability of yes a 'noul' answer must reach for a yes. Below it, the turn cancels. */
export const YES_AT = 0.6

/**
 * The yes/no question for the decision model. A Jev-style server (protocol jev) gets the 'noul'
 * question type: its answer is the probability of yes. Any other protocol gets two choice options,
 * o0 yes and o1 no, since it can't serve 'noul'.
 */
export function yesNoRequest(cfg: DecisionConfig, p: Pending, utterance: string): DecisionRequest {
  const state = `<said>${utterance}</said>\nQuestion asked: ${p.question}`
  if (cfg.protocol === 'jev')
    return { model: cfg.model, state, questions: { next: { type: 'noul', instructions: YES_NO_INSTRUCTIONS, criteria: { yes: 'Yes', no: 'No' } } } }
  return {
    model: cfg.model,
    state,
    questions: { next: { type: 'choice', instructions: YES_NO_INSTRUCTIONS, criteria: { o0: 'Yes: they agree, go ahead', o1: 'No: they decline, cancel, or say something else' } } }
  }
}

/** The verdict in the answer: yes when the probability of yes reaches YES_AT, else the choice o0. */
export function verdictOf(answer: DecisionAnswer | undefined): Verdict {
  if (typeof answer?.noul === 'number') return answer.noul >= YES_AT ? 'yes' : 'no'
  return answer?.choice === 'o0' ? 'yes' : 'no'
}

/** Classifies the next turn. A model that fails cancels: a yes is never run on a failure. */
export async function classifyTurn(
  cfg: DecisionConfig,
  p: Pending,
  utterance: string,
  ask: (req: DecisionRequest) => Promise<{ answers: Record<string, DecisionAnswer> }>
): Promise<Verdict> {
  try {
    return verdictOf((await ask(yesNoRequest(cfg, p, utterance))).answers.next)
  } catch {
    return 'no'
  }
}

/** Is the window still open at `now`? */
export const isOpen = (p: Pending, now: number): boolean => now <= p.expiresAt

/** The approval verb: a deny-like option is "Deny", the rest "Approve". */
const verbFor = (label: string): string => (/\b(deny|reject|decline|no)\b/i.test(label) ? 'Deny' : 'Approve')
const pastFor = (verb: string): string => (verb === 'Deny' ? 'Denied' : 'Approved')

const lowerFirst = (s: string): string => `${s.charAt(0).toLowerCase()}${s.slice(1)}`
const PLACES = ['workspace.open', 'project.open', 'chat.open', 'tabs.activate', 'terminal.focus', 'settings.open']

/** What the action does, as words after "Confirm:": "run check for updates", "go to Alpha (main)". */
export function actionWords(node: NavNode, info?: AnswerInfo): string {
  if (node.action?.type === 'agent.respond' && info) return `${lowerFirst(verbFor(node.label))} "${info.title.replace(/\?$/, '')}" in ${info.chat}`
  if (node.action && PLACES.includes(node.action.type)) return `go to ${node.label}`
  const label = lowerFirst(node.label)
  // A label that starts with its own verb ("Remove project X", "New chat in Y") reads as it is.
  return /^(?:run|go|open|close|start|new|remove|delete|hide|show|collapse|expand|change|set|sort|group|approve|deny|undo|reload|zoom|reset|toggle|force|review)\b/.test(label) ? label : `run ${label}`
}

/**
 * The words read back before a pending action runs: "Confirm: run check for updates?". The same form
 * whether it is irreversible or the pick was unsure, so it is always clear that a yes is wanted.
 */
export function questionFor(node: NavNode, _reason: 'irreversible' | 'unsure', info?: AnswerInfo): string {
  return `Confirm: ${actionWords(node, info)}?`
}

/** What is said once it has run: a place ("Now in ..."), or a change ("Done: ...") */
export function doneFor(node: NavNode, info?: AnswerInfo): string {
  if (node.action?.type === 'agent.respond' && info) {
    const title = info.title.replace(/\?$/, '')
    return `${pastFor(verbFor(node.label))} "${title}" in ${info.chat}`
  }
  const place = node.action !== undefined && PLACES.includes(node.action.type)
  return place ? `Now in ${node.label}` : `Done: ${node.label}`
}

/** A pending confirmation for `node`, opened at `now`. */
export function openPending(node: NavNode, risk: Risk, reason: 'irreversible' | 'unsure', now: number, info?: AnswerInfo): Pending {
  return {
    id: `confirm-${now}`,
    at: now,
    expiresAt: now + CONFIRM_MS,
    question: questionFor(node, reason, info),
    done: doneFor(node, info),
    nodeId: node.id,
    label: node.label,
    action: node.action!,
    risk,
    why: reason
  }
}
