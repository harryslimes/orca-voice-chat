// Scripted turns against the decision server, on the 1.11 fixture (the live capture): confirmation
// and undo as the worker runs them (src/turn.ts planTurn). The state (pending, journal) is carried
// from turn to turn as worker.ts stores it; a performed undoable command is journaled as the worker
// does, and an undo pops the journal. Nothing is performed.
//
//   node --experimental-strip-types eval/confirm-undo.ts [--protocol jev] [--url http://100.73.210.77:8094/v1] [--model Qwen4-35B-A3B-Decision]
//
// The spec's cases: "approve that", "yes", "no, cancel", "close this tab" then "undo that", plus the
// window (a yes after 8 s cancels) and an undo with an empty journal.
import { readFileSync } from 'node:fs'
import { decide, type DecisionConfig } from '../src/nav/decide.ts'
import { buildMap, withAnswer, type NavMap, type Snapshot } from '../src/nav/map.ts'
import { retriever } from '../src/nav/retrieve.ts'
import { planTurn, emptyState, type TurnState } from '../src/nav/turn.ts'
import { popUndo, record } from '../src/nav/undo.ts'
import { CONFIRM_MS, verdictOf, yesNoRequest, type Pending } from '../src/nav/confirm.ts'
import type { Catalog } from '../src/nav/catalog.ts'

const arg = (name: string, fallback = ''): string => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

type FixtureCase = { pending?: { orcaSessionId: string; chat: string; prompt: { promptId: string; kind: 'approval' | 'question'; title: string; options: { id: string; label: string }[]; allowsText: boolean } } }
const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog; cases: FixtureCase[] }
const pending = fx.cases.find((c) => c.pending)!.pending!
const base: NavMap = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, usage: null, now: 0 })
const r = retriever(base)
// The agent in the focused chat is waiting on an approval: the answer is offered, as the worker does.
const map = withAnswer(base, pending.chat, pending.orcaSessionId, pending.prompt)
const answer = { title: pending.prompt.title, chat: pending.chat }

const cfg: DecisionConfig = {
  protocol: arg('protocol', 'jev') as DecisionConfig['protocol'],
  url: arg('url', 'http://100.73.210.77:8094/v1'),
  model: arg('model', 'Qwen4-35B-A3B-Decision'),
  timeoutMs: 60000
}

type Turn = { said: string; at: number; expect: 'confirm' | 'act' | 'cancel' | 'none'; nodeLike?: RegExp; note: string }
const scenarios: { name: string; turns: Turn[] }[] = [
  {
    name: 'approve that, then yes',
    turns: [
      { said: 'approve that', at: 0, expect: 'confirm', nodeLike: /^ans:/, note: 'an approval asks first, reading it back' },
      { said: 'yes', at: 2000, expect: 'act', nodeLike: /^ans:/, note: 'yes runs it' }
    ]
  },
  {
    name: 'approve that, then no, cancel',
    turns: [
      { said: 'approve that', at: 0, expect: 'confirm', nodeLike: /^ans:/, note: 'asks first' },
      { said: 'no, cancel', at: 2000, expect: 'cancel', note: 'no cancels' }
    ]
  },
  {
    name: 'approve that, then yes after the window',
    turns: [
      { said: 'approve that', at: 0, expect: 'confirm', nodeLike: /^ans:/, note: 'asks first' },
      { said: 'yes', at: CONFIRM_MS + 1000, expect: 'cancel', note: 'a yes after 8 s cancels' }
    ]
  },
  {
    name: 'close this tab, then undo that',
    turns: [
      { said: 'close this tab', at: 0, expect: 'act', nodeLike: /^cmd:tab\.close$/, note: 'undoable: runs at once, no question' },
      { said: 'undo that', at: 3000, expect: 'act', nodeLike: /^undo:/, note: 'undo reverses it, from the root' }
    ]
  },
  {
    name: 'undo that, with nothing to undo',
    turns: [{ said: 'undo that', at: 0, expect: 'none', note: 'no undo option without a journal entry' }]
  }
]

async function main(): Promise<void> {
  let passed = 0
  let total = 0
  for (const sc of scenarios) {
    let state: TurnState = emptyState()
    for (const t of sc.turns) {
      total++
      const plan = await planTurn({ map, answer, utterance: t.said, now: t.at, state, cfg, ask: (req) => decide(cfg, req), retriever: r, confirmBelow: 0.6 })
      const nodeId = plan.kind === 'act' ? plan.node.id : plan.kind === 'confirm' ? plan.pending.nodeId : ''
      const ok = plan.kind === t.expect && (!t.nodeLike || t.nodeLike.test(nodeId))
      if (ok) passed++
      const conf = plan.state && 'outcome' in plan ? plan.outcome.steps.map((x) => (x.confidence ?? NaN).toFixed(2)).join(',') : ''
      console.log(`${ok ? 'ok  ' : 'MISS'} ${sc.name} | "${t.said}" -> ${plan.kind}${nodeId ? ` ${nodeId}` : ''} [confidence ${conf}] | ${t.note}`)
      // The worker's state after this turn.
      state = plan.state
      if (plan.kind === 'act' && !plan.dry && plan.node.id === 'cmd:tab.close') {
        state = { ...state, journal: record(state.journal, { id: `j${t.at}`, what: 'close Voice mode chat', at: t.at, inverse: { kind: 'command', command: 'tab.reopenClosed' } }) }
      }
      if (plan.kind === 'act' && plan.node.action?.type === 'undo') state = { ...state, journal: popUndo(state.journal, t.at) }
    }
  }
  // The yes/no verdicts: the probability of yes that the confirmation reads (yes at 0.6 or more).
  const asked: Pending = { id: 'probe', at: 0, expiresAt: CONFIRM_MS, question: 'Approve "Run npm test in the workspace" in Voice mode chat?', done: '', nodeId: '', label: '', action: { type: 'undo' }, risk: 'irreversible', why: 'irreversible' }
  for (const said of ['yes', 'yeah go ahead', 'no, cancel', 'what is the weather']) {
    const ans = (await decide(cfg, yesNoRequest(cfg, asked, said))).answers.next
    console.log(`verdict probe "${said}": noul ${ans.noul?.toFixed(3) ?? 'n/a'} -> ${verdictOf(ans)}`)
  }
  console.log(JSON.stringify({ model: cfg.model, protocol: cfg.protocol, passed, total }))
  if (passed !== total) process.exitCode = 1
}

void main()
