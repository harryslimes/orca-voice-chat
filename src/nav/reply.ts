// What a navigation turn and nav.go answer (VN-1): the outcome, the sentence to speak, the target, the steps
// and the time. Pure: the worker calls toReply once a turn is done.
import type { GoResult, NavReply } from './protocol.ts'

const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

const clip = (text: string): string => (text.length <= 80 ? text : `${text.slice(0, 79).trimEnd()}…`)

/** Plain JSON only: the host refuses the undefined fields a value may carry. */
export function toReply(r: GoResult): NavReply {
  return plain(replyOf(r))
}

function replyOf(r: GoResult): NavReply {
  const target = r.nodeId && r.label ? { id: r.nodeId, label: r.label } : undefined
  const common = { steps: r.steps.length, ms: Math.round(r.totalMs) }
  const legacy = { result: r.result, label: r.label, blocked: r.blocked, note: r.note, error: r.error }
  if (r.cancelled) return { ...legacy, outcome: 'cancelled', said: 'Cancelled', ...common }
  if (r.ask) return { ...legacy, outcome: 'confirm', said: r.ask.question, target, pending: { id: r.ask.id, question: r.ask.question, expiresInMs: r.ask.expiresInMs }, ...common }
  if (r.choose) return { ...legacy, outcome: 'none', said: r.choose.question, choices: r.choose.choices, ...common }
  if (r.result === 'action' && r.blocked) return { ...legacy, outcome: 'blocked', said: clip(`Can't go to ${r.label ?? 'it'} from here`), target, ...common }
  if (r.result === 'action' && r.alreadyThere) return { ...legacy, outcome: 'went', said: r.quiet ? '' : 'Already there', target, ...common }
  if (r.result === 'action') {
    // A place move said nothing when "Say where I landed" is off; an action (a toggle, a command) still says what was done.
    if (r.quiet && r.doneKind === 'place' && !r.spoken) return { ...legacy, outcome: 'went', said: '', target, ...common }
    const verb = r.doneKind === 'action' ? 'Done' : 'Now in'
    const said = r.spoken
      ? r.dryRun ? `Would ${r.doneKind === 'action' ? 'run' : 'go to'} ${r.label}` : r.spoken
      : clip(r.dryRun ? `Would ${r.doneKind === 'action' ? 'run' : 'go to'} ${r.label}` : `${verb} ${r.label}${r.note ? '. Pick its chat tab' : ''}`)
    return { ...legacy, outcome: 'went', said, target, ...common }
  }
  // "Nothing to go back to" and the like are said as they are; a miss is "I couldn't find that".
  if (r.result === 'none') return { ...legacy, outcome: 'none', said: r.spoken ?? "I couldn't find that", ...common }
  return { ...legacy, outcome: 'error', said: 'Navigation failed', ...common }
}
