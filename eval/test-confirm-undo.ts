// Unit checks for confirmation, undo and the risk table (src/risk.ts, src/confirm.ts, src/undo.ts,
// src/turn.ts). Deterministic: a hand-built map and a fake decision model; no server, no Orca.
//   node --experimental-strip-types eval/test-confirm-undo.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { type DecisionConfig, type DecisionRequest, type DecisionResponse } from '../src/nav/decide.ts'
import { CONFIRM_MS, classifyTurn, doneFor, isOpen, openPending, questionFor, verdictOf, yesNoRequest } from '../src/nav/confirm.ts'
import { COMMAND_RISK, riskOf } from '../src/nav/risk.ts'
import { emptyJournal, isWalk, JOURNAL_LIMIT, popUndo, record, sidebarUndo, topEntry, undoLabel, WALK_MS, withUndo, type JournalEntry } from '../src/nav/undo.ts'
import { emptyState, isUnsure, minConfidence, planTurn, type TurnState } from '../src/nav/turn.ts'
import { placeConfidence, runnerUpOf } from '../src/nav/decide.ts'
import { buildMap, CONTROL_NONE, leaves, type NavAction, type NavMap, type NavNode, type Snapshot } from '../src/nav/map.ts'
import type { Catalog } from '../src/nav/catalog.ts'

let passed = 0
const test = (name: string, fn: () => void | Promise<void>): Promise<void> =>
  Promise.resolve()
    .then(fn)
    .then(() => {
      passed++
    })
    .catch((err) => {
      console.error(`FAIL ${name}`)
      throw err
    })

const cfg = { protocol: 'jev' as const, url: 'x', model: 'm' }

// --- A small map: root holds the tab close, two sidebar toggles, an approval menu, a rename, a plugin command, and a place.
const node = (id: string, kind: NavNode['kind'], label: string, extra: Partial<NavNode> = {}): NavNode => ({ id, kind, label, source: 'live', ...extra })
function smallMap(): NavMap {
  const nodes: Record<string, NavNode> = {
    root: node('root', 'menu', 'Orca', { children: ['cmd:tab.close', 'cmd:sidebar.explorer.toggle', 'cmd:tab.rename', 'cmd:plugin:x', 'ws:ws1', 'menu:answer'] }),
    'cmd:tab.close': node('cmd:tab.close', 'action', 'Close tab', { action: { type: 'commands.run', action: 'tab.close' } }),
    'cmd:sidebar.explorer.toggle': node('cmd:sidebar.explorer.toggle', 'action', 'Toggle explorer sidebar', { action: { type: 'commands.run', action: 'sidebar.explorer.toggle' } }),
    'cmd:tab.rename': node('cmd:tab.rename', 'action', 'Rename tab', { action: { type: 'commands.run', action: 'tab.rename' } }),
    'cmd:plugin:x': node('cmd:plugin:x', 'action', 'Probe echo', { action: { type: 'commands.execute', command: 'plugin:local.probe/probe.echo' } }),
    'ws:ws1': node('ws:ws1', 'action', 'nudibranch', { action: { type: 'workspace.open', workspaceId: 'ws1' } }),
    'menu:answer': node('menu:answer', 'menu', 'Approve or deny: Run npm test in the workspace?', { children: ['ans:p-1:allow', 'ans:p-1:deny'] }),
    'ans:p-1:allow': node('ans:p-1:allow', 'action', 'Allow', { action: { type: 'agent.respond', orcaSessionId: 's', promptId: 'p-1', optionId: 'allow' } }),
    'ans:p-1:deny': node('ans:p-1:deny', 'action', 'Deny', { action: { type: 'agent.respond', orcaSessionId: 's', promptId: 'p-1', optionId: 'deny' } })
  }
  return { schema: 1, generator: 7, orcaVersion: '1.4.214', hostApi: '1.11', catalogHash: 'h', builtAt: 0, dirty: false, rootId: 'root', nodes, budget: { maxOptions: 52, retrievalSlots: 0 } }
}
const ANSWER = { title: 'Run npm test in the workspace?', chat: 'Voice mode chat' }

/** A fake decision model: navigation picks the option whose label is `target`; yes/no answers `verdict`. */
function fakeAsk(target: string | null, verdict: 'yes' | 'no' | 'throw' = 'no', confidence?: number, prefer?: (key: string, text: string) => boolean) {
  return async (req: DecisionRequest): Promise<DecisionResponse> => {
    const q = req.questions.next
    if (req.state.includes('Question asked:')) {
      if (verdict === 'throw') throw new Error('model down')
      if (req.questions.next.type === 'noul') return { answers: { next: { choice: '', noul: verdict === 'yes' ? 0.9 : 0.1 } }, latencyMs: 0 }
      return { answers: { next: { choice: verdict === 'yes' ? 'o0' : 'o1' } }, latencyMs: 0 }
    }
    const keys = Object.keys(q.criteria)
    const label = (text: string): string => text.split(' (')[0].split('. Contains')[0].replace(/^(Action|Menu|Workspace|Chat|Terminal): /, '')
    const contains = (text: string): string[] => (text.split('. Contains: ')[1] ?? '').split('; ')
    let key = keys.find((k) => (prefer ? prefer(k, q.criteria[k]) : false))
    if (!key && target) key = keys.find((k) => label(q.criteria[k]) === target)
    if (!key && target) key = keys.find((k) => q.criteria[k].startsWith('Menu:') && contains(q.criteria[k]).includes(target))
    key ??= keys.find((k) => q.criteria[k].startsWith('None of these'))!
    const probs = confidence === undefined ? undefined : { [key]: confidence }
    return { answers: { next: { choice: key, confidence, probabilities: probs } }, latencyMs: 0 }
  }
}
const T0 = 1_000_000

await test('risk: every Orca command in the live capture is in the table', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
  const ids = (fx.snapshot.commands ?? []).filter((c) => c.source === 'orca').map((c) => c.id)
  const missing = [...ids, ...fx.catalog.actions.map((a) => a.action)].filter((id) => !(id in COMMAND_RISK))
  assert.deepEqual([...new Set(missing)], [], 'commands without a risk class')
})

await test('risk: classes for each kind of action', () => {
  const act = (action: NavAction) => riskOf(action).risk
  assert.equal(act({ type: 'workspace.open', workspaceId: 'w' }), 'safe')
  assert.equal(act({ type: 'chat.open', workspaceId: null, sessionId: 's' }), 'safe')
  assert.equal(act({ type: 'tabs.activate', tabId: 't' }), 'safe')
  assert.equal(act({ type: 'undo' }), 'safe')
  assert.equal(act({ type: 'agent.respond', orcaSessionId: 's', promptId: 'p', optionId: 'deny' }), 'irreversible')
  assert.equal(act({ type: 'commands.run', action: 'tab.close' }), 'undoable')
  assert.equal(act({ type: 'commands.run', action: 'sidebar.ports.toggle' }), 'undoable')
  assert.equal(act({ type: 'commands.run', action: 'tab.rename' }), 'irreversible')
  assert.equal(act({ type: 'commands.run', action: 'some.future.delete' }), 'irreversible', 'an unclassified command asks first')
  assert.equal(act({ type: 'commands.execute', command: 'plugin:local.probe/probe.echo' }), 'irreversible', "another plugin's command asks first")
  assert.equal(act({ type: 'commands.execute', command: 'tab.close' }), 'undoable', 'an Orca command run by id is classed by the table')
  assert.equal(act({ type: 'commands.execute', command: 'plugin:local.voice-chat/voice-chat.muteSpeech' }), 'irreversible', 'a plugin command run by id asks first, even this plugin\'s own')
  assert.equal(act({ type: 'voice.control', control: 'muteSpeech' }), 'safe', 'a Voice panel control, run in-process, goes at once')
})

await test('risk: a close reverses by reopening, and a move by the other move', () => {
  assert.deepEqual(COMMAND_RISK['tab.close'], { risk: 'undoable', reverse: { command: 'tab.reopenClosed' } })
  assert.deepEqual(COMMAND_RISK['tab.moveLeft'], { risk: 'undoable', reverse: { command: 'tab.moveRight' } })
})

await test('journal: newest first, at most 20, the oldest falls off', () => {
  let j = emptyJournal()
  for (let i = 0; i < JOURNAL_LIMIT + 5; i++) j = record(j, { id: `e${i}`, what: `w${i}`, at: i, inverse: { kind: 'command', command: 'c' } })
  assert.equal(j.entries.length, JOURNAL_LIMIT)
  assert.equal(topEntry(j)!.id, `e${JOURNAL_LIMIT + 4}`)
  assert.equal(j.entries[JOURNAL_LIMIT - 1].id, 'e5', 'the five oldest are gone')
})

await test('journal: undo walks further back, one entry per undo', () => {
  let j = emptyJournal()
  j = record(j, { id: 'a', what: 'close tab', at: 0, inverse: { kind: 'command', command: 'tab.reopenClosed' } })
  j = record(j, { id: 'b', what: 'toggle explorer sidebar', at: 1, inverse: { kind: 'command', command: 'sidebar.explorer.toggle' } })
  assert.equal(undoLabel(topEntry(j)!), 'Undo: toggle explorer sidebar')
  j = popUndo(j, T0)
  assert.equal(undoLabel(topEntry(j)!), 'Undo: close tab', 'the next undo is the one before')
  assert.equal(isWalk(j, T0 + 5_000), true, 'within 60 s: a walk')
  assert.equal(isWalk(j, T0 + WALK_MS + 1), false, 'past 60 s: a fresh undo')
  j = popUndo(j, T0 + 5_000)
  assert.equal(topEntry(j), null)
})

await test('undo root option: first among the root options, within the first 26 slots, budget kept', () => {
  const m = smallMap()
  const e: JournalEntry = { id: 'x', what: 'close Voice mode chat', at: 0, inverse: { kind: 'command', command: 'tab.reopenClosed' } }
  const w = withUndo(m, e)
  assert.equal(w.nodes.root.children![0], 'undo:x')
  assert.equal(w.nodes['undo:x'].label, 'Undo: close Voice mode chat')
  assert.deepEqual(w.nodes['undo:x'].action, { type: 'undo' })
  assert.ok(w.nodes.root.children!.length + 1 <= 52, 'children plus None fit the budget')
})

await test('undo root option on a full root: a pin steps aside, the tree stays reachable', () => {
  const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
  const base = buildMap(fx.snapshot, fx.catalog, { maxOptions: 26, retrievalSlots: 0, now: 0 })
  const e: JournalEntry = { id: 'x', what: 'close tab', at: 0, inverse: { kind: 'command', command: 'tab.reopenClosed' } }
  const w = withUndo(base, e)
  assert.ok(w.nodes.root.children!.length + 1 <= 26, 'children plus None fit the budget')
  assert.equal(w.nodes.root.children![0], 'undo:x')
  const reach = new Set(leaves(w).filter((id) => !id.startsWith('undo:')))
  assert.equal(reach.size, new Set(leaves(base)).size, 'every leaf is still reachable')
  assert.ok([...new Set(leaves(base))].every((id) => reach.has(id)))
})

await test('sidebar undo: puts back only what changed', () => {
  const closed = { leftSidebarOpen: true, rightSidebarOpen: false, rightSidebarTab: null }
  const open = { ...closed, rightSidebarOpen: true, rightSidebarTab: 'explorer' }
  assert.deepEqual(sidebarUndo(closed, open), ['sidebar.right.toggle'], 'opened: close it')
  assert.deepEqual(sidebarUndo(open, closed), ['sidebar.explorer.toggle'], 'closed: show its tab again')
  assert.deepEqual(sidebarUndo(open, { ...open, rightSidebarTab: 'ports' }), ['sidebar.explorer.toggle'], 'tab changed: show the old tab')
  assert.deepEqual(sidebarUndo(closed, closed), [], 'nothing changed: nothing to undo')
  assert.deepEqual(sidebarUndo(closed, { ...closed, leftSidebarOpen: false }), ['sidebar.left.toggle'])
})

await test('confirm: the window is 8 seconds, inclusive', () => {
  const p = openPending(smallMap().nodes['ans:p-1:allow'], 'irreversible', 'irreversible', T0, ANSWER)
  assert.equal(p.expiresAt - p.at, CONFIRM_MS)
  assert.equal(isOpen(p, T0 + CONFIRM_MS), true)
  assert.equal(isOpen(p, T0 + CONFIRM_MS + 1), false)
})

await test('confirm: readback and done wording for an approval', () => {
  const n = smallMap().nodes['ans:p-1:allow']
  assert.equal(questionFor(n, 'irreversible', ANSWER), 'Confirm: approve "Run npm test in the workspace" in Voice mode chat?')
  assert.equal(doneFor(n, ANSWER), 'Approved "Run npm test in the workspace" in Voice mode chat')
  const d = smallMap().nodes['ans:p-1:deny']
  assert.equal(questionFor(d, 'irreversible', ANSWER), 'Confirm: deny "Run npm test in the workspace" in Voice mode chat?')
  assert.equal(questionFor(smallMap().nodes['cmd:tab.close'], 'unsure'), 'Confirm: close tab?')
})

const JEV: DecisionConfig = { protocol: 'jev', url: 'x', model: 'm' }
const OPENAI: DecisionConfig = { protocol: 'openai-json', url: 'x', model: 'm' }

await test('confirm: a noul probability of 0.6 or more is yes; below it, no', () => {
  assert.equal(verdictOf({ choice: '', noul: 0.6 }), 'yes', 'at the threshold is yes')
  assert.equal(verdictOf({ choice: '', noul: 0.677 }), 'yes')
  assert.equal(verdictOf({ choice: '', noul: 0.5999 }), 'no', 'just below cancels')
  assert.equal(verdictOf({ choice: '', noul: 0.14 }), 'no')
  assert.equal(verdictOf({ choice: 'o0' }), 'yes', 'a choice answer (no probability) reads o0')
  assert.equal(verdictOf({ choice: 'o1' }), 'no')
  assert.equal(verdictOf(undefined), 'no')
})

await test('confirm: a jev server gets the noul question; another protocol gets two choices', () => {
  const p = openPending(smallMap().nodes['ans:p-1:allow'], 'irreversible', 'irreversible', T0, ANSWER)
  const n = yesNoRequest(JEV, p, 'yes').questions.next
  assert.equal(n.type, 'noul')
  assert.deepEqual(Object.keys(n.criteria), ['yes', 'no'])
  assert.equal(yesNoRequest(OPENAI, p, 'yes').questions.next.type, 'choice')
})

await test('confirm: a yes is yes, anything else is no, a failing model cancels', async () => {
  const p = openPending(smallMap().nodes['ans:p-1:allow'], 'irreversible', 'irreversible', T0, ANSWER)
  assert.equal(await classifyTurn(JEV, p, 'yes', fakeAsk(null, 'yes')), 'yes')
  assert.equal(await classifyTurn(JEV, p, 'no, cancel', fakeAsk(null, 'no')), 'no')
  assert.equal(await classifyTurn(JEV, p, 'what is the weather', fakeAsk(null, 'no')), 'no')
  assert.equal(await classifyTurn(JEV, p, 'yes', fakeAsk(null, 'throw')), 'no', 'a yes is never run on a failure')
})

const approve = (state: TurnState, now: number, utterance: string, verdict: 'yes' | 'no' = 'no') =>
  planTurn({ map: smallMap(), answer: ANSWER, utterance, now, state, cfg, ask: fakeAsk('Allow', verdict), confirmBelow: 0.6 })

await test('approve that: asks first, yes runs it, no cancels', async () => {
  const asked = await approve(emptyState(), T0, 'approve that')
  assert.equal(asked.kind, 'confirm')
  if (asked.kind !== 'confirm') throw new Error('unreachable')
  assert.equal(asked.pending.question, 'Confirm: approve "Run npm test in the workspace" in Voice mode chat?')
  assert.equal(asked.state.pending?.nodeId, 'ans:p-1:allow', 'the answer is held, not sent')

  const yes = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'yes', now: T0 + 2_000, state: asked.state, cfg, ask: fakeAsk(null, 'yes'), confirmBelow: 0.6 })
  assert.equal(yes.kind, 'act')
  if (yes.kind === 'act') {
    assert.equal(yes.node.action!.type, 'agent.respond')
    assert.equal(yes.confirmed?.done, 'Approved "Run npm test in the workspace" in Voice mode chat')
    assert.equal(yes.state.pending, null)
  }

  const no = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'no, cancel', now: T0 + 2_000, state: asked.state, cfg, ask: fakeAsk(null, 'no'), confirmBelow: 0.6 })
  assert.deepEqual(no.kind === 'cancel' ? [no.kind, no.why, no.state.pending] : [], ['cancel', 'declined', null])
})

await test('the window opens when the question is asked, not when the turn arrived', async () => {
  const asked = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'approve that', now: T0, clock: () => T0 + 5_000, state: emptyState(), cfg, ask: fakeAsk('Allow', 'no'), confirmBelow: 0.6 })
  assert.equal(asked.kind, 'confirm')
  if (asked.kind === 'confirm') assert.equal(asked.pending.expiresAt, T0 + 5_000 + CONFIRM_MS)
})

await test('timeout: a turn after 8 seconds cancels, even if it says yes', async () => {
  const asked = await approve(emptyState(), T0, 'approve that')
  const late = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'yes', now: T0 + CONFIRM_MS + 1, state: asked.kind === 'confirm' ? asked.state : emptyState(), cfg, ask: fakeAsk(null, 'yes'), confirmBelow: 0.6 })
  assert.equal(late.kind, 'cancel')
  if (late.kind === 'cancel') assert.equal(late.why, 'timeout')
})

await test('a turn that is neither an answer nor a request cancels the pending action', async () => {
  const asked = await approve(emptyState(), T0, 'approve that')
  const other = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'what is the weather', now: T0 + 1_000, state: asked.kind === 'confirm' ? asked.state : emptyState(), cfg, ask: fakeAsk(null, 'no'), confirmBelow: 0.6 })
  assert.equal(other.kind, 'cancel')
})

// Test 4 (point 12): a request said while a question waits ran only when said again, as the first was spent
// as a "no". It now drops the question and runs.
await test('a new request while a question waits drops the question and runs', async () => {
  const asked = await approve(emptyState(), T0, 'approve that')
  const state = asked.kind === 'confirm' ? asked.state : emptyState()
  const back = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'go back', now: T0 + 1_000, state, cfg, ask: fakeAsk(null, 'yes'), confirmBelow: 0.6 })
  assert.equal(back.kind, 'history')
  assert.equal(back.state.pending, null)
  const open = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'open the explorer', now: T0 + 1_000, state, cfg, ask: fakeAsk('Toggle explorer sidebar', 'yes'), confirmBelow: 0.6 })
  assert.notEqual(open.kind, 'cancel')
  assert.equal(open.state.pending, null)
})

// Test 4 (points 17 and 18): the answer words, with no model.
await test('confirm, yes, affirmative, go ahead, do it are yes; cancel, no, stop are no', async () => {
  const asked = await approve(emptyState(), T0, 'approve that')
  const state = asked.kind === 'confirm' ? asked.state : emptyState()
  for (const u of ['confirm', 'Confirm.', 'yes', 'Yes please.', 'affirmative', 'go ahead', 'do it', 'Okay, confirm.']) {
    const p = await planTurn({ map: smallMap(), answer: ANSWER, utterance: u, now: T0 + 1_000, state, cfg, ask: fakeAsk(null, 'throw'), confirmBelow: 0.6 })
    assert.equal(p.kind, 'act', u)
  }
  for (const u of ['cancel', 'Cancel.', 'no', 'No, cancel.', 'stop', 'never mind']) {
    const p = await planTurn({ map: smallMap(), answer: ANSWER, utterance: u, now: T0 + 1_000, state, cfg, ask: fakeAsk(null, 'throw'), confirmBelow: 0.6 })
    assert.deepEqual(p.kind === 'cancel' ? p.why : p.kind, 'declined', u)
  }
})

await test('close this tab runs at once (undoable), then undo reverses it from the root', async () => {
  const closed = await planTurn({ map: smallMap(), utterance: 'close this tab', now: T0, state: emptyState(), cfg, ask: fakeAsk('Close tab'), confirmBelow: 0.6 })
  assert.equal(closed.kind, 'act', 'no confirmation for an undoable action')
  if (closed.kind !== 'act') throw new Error('unreachable')
  assert.equal(closed.node.id, 'cmd:tab.close')
  const journal = record(emptyState().journal, { id: 'j1', what: 'close Voice mode chat', at: T0, inverse: { kind: 'command', command: 'tab.reopenClosed' } })
  const undo = await planTurn({ map: smallMap(), utterance: 'undo that', now: T0 + 1_000, state: { pending: null, journal }, cfg, ask: fakeAsk('Undo: close Voice mode chat'), confirmBelow: 0.6 })
  assert.equal(undo.kind, 'act')
  if (undo.kind === 'act') assert.equal(undo.node.action!.type, 'undo')
})

/** A pick at `pick`, with one rival (not "None of these") at `rival`: the probabilities the decision server gives. */
function twoWay(target: string, pick: number, rival: number) {
  return async (req: DecisionRequest): Promise<DecisionResponse> => {
    const criteria = req.questions.next.criteria
    const keys = Object.keys(criteria)
    const label = (text: string): string => text.split(' (')[0].replace(/^(Action|Menu|Workspace|Chat|Terminal): /, '')
    const key = keys.find((k) => label(criteria[k]) === target)!
    const other = keys.find((k) => k !== key && !criteria[k].startsWith('None of these'))!
    return { answers: { next: { choice: key, confidence: pick, probabilities: { [key]: pick, [other]: rival } } }, latencyMs: 0 }
  }
}

await test('an unsure undoable pick asks ("Did you mean ...?") unless it clearly leads; a sure one does not', async () => {
  // Close to its rival (0.3 against 0.28): not clearly ahead, so it asks.
  const unsure = await planTurn({ map: smallMap(), utterance: 'close the tab', now: T0, state: emptyState(), cfg, ask: twoWay('Close tab', 0.3, 0.28), confirmBelow: 0.6 })
  assert.equal(unsure.kind, 'confirm')
  if (unsure.kind === 'confirm') assert.equal(unsure.pending.question, 'Confirm: close tab?')
  // Clearly ahead of every other place (no rival above 0.3 / 2.5): an undoable move goes in one turn, like a safe one.
  const lead = await planTurn({ map: smallMap(), utterance: 'close the tab', now: T0, state: emptyState(), cfg, ask: twoWay('Close tab', 0.9, 0.05), confirmBelow: 0.6 })
  assert.equal(lead.kind, 'act')
  const sure = await planTurn({ map: smallMap(), utterance: 'close the tab', now: T0, state: emptyState(), cfg, ask: fakeAsk('Close tab', 'no', 0.9), confirmBelow: 0.6 })
  assert.equal(sure.kind, 'act')
  const off = await planTurn({ map: smallMap(), utterance: 'close the tab', now: T0, state: emptyState(), cfg, ask: twoWay('Close tab', 0.3, 0.28), confirmBelow: 0 })
  assert.equal(off.kind, 'act', 'threshold 0 turns the rule off')
  assert.equal(minConfidence([{ confidence: 0.9 }, {}, { confidence: 0.4 }]), 0.4)
  assert.equal(minConfidence([{}]), undefined)
})

await test('a dry run asks nothing and holds nothing', async () => {
  const dry = await planTurn({ map: smallMap(), answer: ANSWER, utterance: 'approve that', now: T0, state: emptyState(), cfg, ask: fakeAsk('Allow', 'no'), confirmBelow: 0.6, dryRun: true })
  assert.equal(dry.kind, 'act')
  if (dry.kind === 'act') assert.equal(dry.dry, true)
})

await test('none: nothing to act on keeps the state', async () => {
  const s = emptyState()
  const r = await planTurn({ map: smallMap(), utterance: 'the weather', now: T0, state: s, cfg, ask: fakeAsk(null), confirmBelow: 0.6 })
  assert.equal(r.kind, 'none')
  if (r.kind === 'none') assert.equal(r.outcome.result, 'none')
  assert.equal(CONTROL_NONE, 'ctl:none')
})

// The owner's "Open the voice chat workspace" (2026-12-13): probability split between the project, its
// workspaces and "None of these", with no other place close. A safe move then goes without asking.
await test('a safe pick that clearly leads every other place goes in one turn', () => {
  const m = smallMap()
  m.nodes['proj:p'] = node('proj:p', 'action', 'Project voice-chat', { action: { type: 'project.open', projectId: 'p' }, project: 'p' })
  m.nodes['ws:a'] = node('ws:a', 'action', 'voice-chat (master)', { action: { type: 'workspace.open', workspaceId: 'a' }, project: 'p' })
  const options = [
    { key: 'o0', id: 'ws:a', text: '', block: 'root' as const },
    { key: 'o1', id: 'proj:p', text: '', block: 'root' as const },
    { key: 'o2', id: 'ws:ws1', text: '', block: 'root' as const },
    { key: 'o3', id: CONTROL_NONE, text: '', block: 'root' as const }
  ]
  const probs = { o0: 0.33, o1: 0.12, o2: 0.13, o3: 0.21 }
  assert.ok(Math.abs((placeConfidence(m, options, 'ws:a', probs).placeConfidence ?? 0) - 0.45) < 1e-9)
  assert.equal(runnerUpOf(m, options, 'ws:a', probs).runnerUp, 0.13)
  const step = { confidence: 0.33, placeConfidence: 0.45, runnerUp: 0.13 }
  assert.equal(isUnsure([step], 0.6, true), false, '0.45 is over 2.5 x 0.13')
  assert.equal(isUnsure([step], 0.6, false), true, 'not a safe move: asks')
  assert.equal(isUnsure([{ confidence: 0.32, runnerUp: 0.29 }], 0.6, true), true, 'two places close together: asks')
  assert.equal(isUnsure([{ confidence: 0.2, runnerUp: 0.01 }], 0.6, true), true, 'below the floor: asks')
  assert.equal(isUnsure([{ confidence: 0.3 }], 0.6, true), true, 'no probabilities: asks')
  assert.equal(isUnsure([{ confidence: 0.7 }], 0.6, false), false)
})

// The owner's "Go back." after Settings asked "Did you mean go back to: Notifications settings?". A plain go back
// goes at once: no model, no question, even when the model would be unsure.
await test('a plain "go back" goes at once, with no question', async () => {
  const m = smallMap()
  m.nodes['nav:back'] = node('nav:back', 'action', 'Go back to: Notifications settings', { action: { type: 'settings.open', page: 'notifications' } })
  m.nodes.root = { ...m.nodes.root, children: ['nav:back', ...m.nodes.root.children!] }
  const never = async (): Promise<DecisionResponse> => {
    throw new Error('the model is not asked')
  }
  for (const u of ['Go back.', 'Navigate back.', 'go back again']) {
    const p = await planTurn({ map: m, utterance: u, now: T0, state: emptyState(), cfg, ask: never, confirmBelow: 0.6 })
    assert.equal(p.kind, 'history', u)
    if (p.kind === 'history') assert.deepEqual(p.cmd, { dir: 'back', steps: 1 }, u)
  }
  // With nothing to go back to there is still no question to the model: the worker says so (history).
  const none = await planTurn({ map: smallMap(), utterance: 'Go back.', now: T0, state: emptyState(), cfg, ask: never, confirmBelow: 0.6 })
  assert.equal(none.kind, 'history', 'no option, no model')
})

console.log(`confirm and undo: ${passed} checks ok`)
