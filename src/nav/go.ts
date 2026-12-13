// One navigation turn: read what the decision needs, plan the turn (turn.ts), do it (go-act.ts) and say
// what happened (reply.ts). Called in-process by a voice turn, and by the Voice panel's "Where to?".
import type { OrcaWorkerApi } from 'orca/worker'
import { decide } from './decide.ts'
import { offerBack } from './history.ts'
import { withAnswer } from './map.ts'
import type { GoResult } from './protocol.ts'
import { offerAppBack } from './backend.ts'
import { pendingAnswer, readScreen, readState, wireSeen, writeState } from './worker-reads.ts'
import { loadHistory, readAppHistory, verifiedAlive } from './worker-history.ts'
import { CONFIRM_BELOW_DEFAULT, CONFIRM_MS } from './confirm.ts'
import { planTurn, type TurnState } from './turn.ts'
import { activeDecision, current, decisionConfig, retrieverFor, setting } from './engine.ts'
import { actTurn, blockedElsewhere, doneKindOf, walkTurn } from './go-act.ts'

const LAST_KEY = 'lastResult'

let orca: OrcaWorkerApi
export function initGo(api: OrcaWorkerApi): void {
  orca = api
}

/** The voice note voice mode adds to the first message to a chat, in case a transcript carries it. */
export function stripVoiceNote(prompt: string): string {
  return prompt.replace(/^\s*\[Voice mode:[^\]]*\]\s*/i, '')
}

export async function go(utterance: string, dryRun = false, source = ''): Promise<GoResult> {
  const t0 = Date.now()
  const marks: string[] = []
  const mark = (what: string) => marks.push(`${what} ${Date.now() - t0}`)
  // Everything the decision needs, read at once: each is a host call or two.
  const answerP = pendingAnswer().finally(() => mark('prompt'))
  const stateP = readState().finally(() => mark('state'))
  const screenP = readScreen().finally(() => mark('screen'))
  const [cfg, beam, confirmBelow, sayLanding, openChat, h, { map: base }, screen, appH] = await Promise.all([
    decisionConfig(),
    setting('beamBelow', 0),
    activeDecision().then((d) => d.server?.confirm ?? CONFIRM_BELOW_DEFAULT),
    setting('sayLanding', true),
    setting('openWithoutChat', 'open'),
    loadHistory(),
    current().finally(() => mark('map')),
    screenP,
    readAppHistory()
  ])
  const [alive, answer, state] = await Promise.all([appH ? null : verifiedAlive(base, h).finally(() => mark('history')), answerP, stateP])
  // Go back: the app's previous entry when the host has its history, else the stack's (history.ts).
  const withBack = appH ? offerAppBack(base, appH) : offerBack(base, h, Date.now(), alive ?? undefined)
  const m = answer ? withAnswer(withBack, answer.chat, answer.orcaSessionId, answer.prompt) : withBack
  const now = Date.now()
  // "Say where I landed" off: a place move says nothing (reply.ts).
  const quiet = !sayLanding
  const said = stripVoiceNote(utterance)
  const plan = await planTurn({
    map: m,
    answer: answer ? { title: answer.prompt.title, chat: answer.chat } : undefined,
    utterance: said,
    now,
    state,
    cfg,
    ask: (req) => decide(cfg, req),
    retriever: m.budget && m.budget.retrievalSlots > 0 ? retrieverFor(base) : undefined,
    beamBelow: beam > 0 ? beam : undefined,
    screen,
    seen: wireSeen,
    hostHas: (method) => orca.host.has(method as never),
    confirmBelow,
    dryRun,
    clock: () => Date.now()
  })
  mark('plan')
  let next: TurnState = plan.state
  let result: GoResult

  if (plan.kind === 'none') {
    result = { ...plan.outcome, utterance, dryRun }
  } else if (plan.kind === 'cancel') {
    result = { steps: [], totalMs: 0, result: 'none', utterance, dryRun, cancelled: true }
  } else if (plan.kind === 'confirm') {
    // Asked, not done: the reply reads the question back, and the next turn answers it.
    const p = plan.pending
    const node = m.nodes[p.nodeId]
    const doneKind = node?.action ? doneKindOf(node.action) : 'place'
    result = { ...plan.outcome, utterance, label: node?.label, dryRun, doneKind, ask: { id: p.id, question: p.question, expiresInMs: CONFIRM_MS } }
  } else if (plan.kind === 'say') {
    // Nothing to do, and the reason said ("I can't do that by voice yet": host-actions.ts).
    result = { steps: [], totalMs: 0, result: 'none', utterance, dryRun, spoken: plan.text }
  } else if (plan.kind === 'choose') {
    // Several places answer to the words: the question, and the names to choose from (shortcut.ts).
    result = { steps: [], totalMs: 0, result: 'none', utterance, dryRun, choose: { question: plan.question, choices: plan.choices } }
  } else if (plan.kind === 'history') {
    const label = plan.cmd.dir === 'back' ? 'the place before' : 'the place after'
    result = { steps: [], totalMs: 0, result: 'action', utterance, dryRun, doneKind: 'place', quiet, label }
    if (!plan.dry) await walkTurn(base, plan.cmd, result)
  } else if (plan.kind === 'here') {
    // The place asked for is on screen: nothing moves (here.ts).
    result = { ...plan.outcome, utterance, label: plan.node.label, dryRun, doneKind: doneKindOf(plan.node.action!), alreadyThere: true, quiet }
  } else {
    const node = plan.node
    result = { ...plan.outcome, utterance, label: node.label, dryRun, doneKind: doneKindOf(node.action!), quiet }
    if (plan.confirmed) result.spoken = plan.confirmed.done
    // A dry run says what it would do and changes nothing.
    if (!plan.dry) next = await actTurn({ base, node, said, now, state, openChat, confirmed: !!plan.confirmed }, result)
    blockedElsewhere(node.action!, result)
  }

  mark('act')
  if (!dryRun) await writeState(next).catch((err) => orca.log(`state not saved: ${String(err)}`))
  mark('saved')
  // Orca passes only JSON back to panels: no undefined fields (a "none" has no label or node).
  const clean = JSON.parse(JSON.stringify(result)) as GoResult
  const what = result.ask ? `ask "${result.ask.question}"` : result.cancelled ? 'cancelled' : result.choose ? 'choose' : `${result.result} ${plan.kind === 'act' ? plan.node.id : plan.kind}`
  orca.log(`go "${utterance}"${source ? ` (${source})` : ''} -> ${what} in ${result.steps.length} steps, ${Math.round(result.totalMs)} ms${result.error ? `: ${result.error}` : ''} (ms since asked: ${marks.join(', ')})`)
  await orca.storage.set(LAST_KEY, clean as unknown as Parameters<typeof orca.storage.set>[1]).catch(() => undefined)
  orca.panels.post('nav.result', clean)
  return clean
}
