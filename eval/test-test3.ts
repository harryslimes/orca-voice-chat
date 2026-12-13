// Unit checks for the third live test (2026-12-13): go back and forward by the words (steps.ts, history.ts),
// already there (here.ts), the quiet setting and the reply (reply.ts), home chats and new chats (shortcut.ts),
// the open-without-chat policy (open-chat.ts), the app-history seam (backend.ts), and the confirm rule for
// undoable actions (turn.ts asksFirst). Offline and deterministic.
//   node --experimental-strip-types eval/test-test3.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { historyCommand, FORWARD_ID } from '../src/nav/steps.ts'
import { emptyHistory, goBack, goForward, record, walk, WALK_MS, type NavHistory, type Place } from '../src/nav/history.ts'
import { alreadyHere } from '../src/nav/here.ts'
import { toReply } from '../src/nav/reply.ts'
import { homeChats, newChatShortcut, orNames, preAnswer, shortcutFor } from '../src/nav/shortcut.ts'
import { hasNoChat, openChatMode } from '../src/nav/open-chat.ts'
import { appHistoryUsable } from '../src/nav/backend.ts'
import { asksFirst, planTurn, emptyState, type TurnInput } from '../src/nav/turn.ts'
import { buildMap, type NavMap, type Snapshot } from '../src/nav/map.ts'
import { riskOf } from '../src/nav/risk.ts'
import type { GoResult } from '../src/nav/protocol.ts'
import type { DecisionResponse } from '../src/nav/decide.ts'
import type { Catalog } from '../src/nav/catalog.ts'

let n = 0
const check = (name: string, fn: () => void | Promise<void>) => Promise.resolve(fn()).then(() => {
  n++
  return name
})

// --- Phrases: the history command each one is (steps.ts).
const BACK = [
  ['Go back.', 1], ['go back', 1], ['Back.', 1], ['Go back again.', 1], ['go back twice', 2], ['Go back twice.', 2], ['back two steps', 2], ['Two steps back.', 2],
  ['2 steps back', 2], ['go back 3 times', 3], ['back 2', 2], ['Okay, go back please', 1], ['Orca, go back.', 1], ['navigate back', 1], ['go back to where I was before', 1], ['previous place', 1], ['take me back', 1]
] as const
const FORWARD = [['go forward', 1], ['Go forward.', 1], ['go forward twice', 2], ['forward two steps', 2]] as const
const NOT_HISTORY = ['go back to the tasks view', 'go back to settings', 'back up the database', 'background', 'open the back end project', 'back to the start', 'go back a lot', 'start a chat in snowstorm']

// --- The fixture's map (the 1.11 capture, with the two home chats and the workspaces of the test).
const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const map: NavMap = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, now: 0 })
const wsOf = (name: string) => fx.snapshot.workspaces.find((w) => w.name === name)!

const cfg = { protocol: 'jev' as const, url: 'x', model: 'm' }
const neverAsk = async (): Promise<DecisionResponse> => {
  throw new Error('the model is not asked')
}
const T0 = 1_000_000
const at = (label: string): Place => ({ keys: [`ws:${label}`], ws: label, label, action: { type: 'workspace.open', workspaceId: label } })
const ALL = new Set(['ws:A', 'ws:B', 'ws:C'])
const names = (h: NavHistory) => h.places.map((p) => p.label)
const turn = (utterance: string, extra: Partial<TurnInput> = {}) =>
  planTurn({ map, utterance, now: T0, state: emptyState(), cfg, ask: neverAsk, confirmBelow: 0.6, ...extra })

const results: string[] = []
results.push(await check('phrases: back, forward, and their counts', () => {
  for (const [u, steps] of BACK) assert.deepEqual(historyCommand(u), { dir: 'back', steps }, u)
  for (const [u, steps] of FORWARD) assert.deepEqual(historyCommand(u), { dir: 'forward', steps }, u)
  for (const u of NOT_HISTORY) assert.equal(historyCommand(u), null, u)
  assert.equal(FORWARD_ID, 'nav:forward')
}))

// --- The walk (history.ts): back and forward move the cursor, push nothing, and a walk ends with the next move.
const FOUR = new Set(['ws:A', 'ws:B', 'ws:C', 'ws:D'])
results.push(await check('walk: back by one, two and past the oldest; forward back again', () => {
  let h = emptyHistory()
  h = record(h, at('A'), T0)
  h = record(h, at('B'), T0 + 1)
  h = record(h, at('C'), T0 + 2)
  h = record(h, at('D'), T0 + 3)
  const two = walk(h, FOUR, T0 + 4, 'back', 2)!
  assert.equal(two.place.label, 'B', 'two steps back from D is B')
  assert.equal(two.moved, 2)
  assert.deepEqual(names(two.h), ['D', 'C', 'B', 'A'], 'a walk pushes nothing')
  const fwd = walk(two.h, FOUR, T0 + 5, 'forward', 1)!
  assert.equal(fwd.place.label, 'C', 'forward is one place towards the newest')
  assert.equal(fwd.h.pos, 1)
  assert.equal(walk(fwd.h, FOUR, T0 + 6, 'forward', 5)!.place.label, 'D', 'a count past the newest stops at it')
  // Past the oldest with four live places, the walk wraps to the newest ("Back to the start").
  const wrapped = walk(h, FOUR, T0 + 4, 'back', 4)!
  assert.equal(wrapped.place.label, 'D', 'the fourth step wraps to the newest')
  assert.equal(wrapped.wrap, true)
  assert.equal(walk(emptyHistory(), FOUR, T0, 'back', 2), null, 'nothing to go back to')
  assert.equal(walk(h, FOUR, T0, 'forward', 1), null, 'nothing ahead when no walk is on')
  assert.equal(goForward(h, FOUR, T0), null)
  assert.ok(goBack(h, FOUR, T0 + WALK_MS + 10), 'a back move after the walk window is still there')
}))

results.push(await check('walk: a gone place is skipped, and a walk ends at the first non-walk move', () => {
  let h = emptyHistory()
  h = record(h, at('A'), T0)
  h = record(h, at('B'), T0 + 1)
  h = record(h, at('C'), T0 + 2)
  const alive = new Set(['ws:A', 'ws:C'])
  const w = walk(h, alive, T0 + 3, 'back', 1)!
  assert.equal(w.place.label, 'A', 'B is gone: back goes to A')
  assert.equal(goBack(h, ALL, T0)!.place.label, 'B')
  const ended = record(goBack(h, ALL, T0 + 3)!.h, at('D'), T0 + 4)
  assert.equal(goForward(ended, ALL, T0 + 4), null, 'a new place ends the walk')
}))

// --- Already there (here.ts): the screen says where the person is; the place asked for is that.
const screen = { view: 'terminal', focusedWorkspaceId: 'ws1', activeTabId: 'tab-chat', activeSessionId: 'sess-1' }
results.push(await check('already there: workspace, tab, chat, view and Settings', () => {
  assert.equal(alreadyHere({ type: 'workspace.open', workspaceId: 'ws1' }, screen), true)
  assert.equal(alreadyHere({ type: 'workspace.open', workspaceId: 'ws2' }, screen), false)
  assert.equal(alreadyHere({ type: 'tabs.activate', tabId: 'tab-chat', workspaceId: 'ws1' }, screen), true)
  assert.equal(alreadyHere({ type: 'tabs.activate', tabId: 'tab-term', workspaceId: 'ws1' }, screen), false)
  assert.equal(alreadyHere({ type: 'chat.open', workspaceId: 'ws1', sessionId: 'sess-1' }, screen), true)
  assert.equal(alreadyHere({ type: 'chat.open', workspaceId: 'ws1', sessionId: 'sess-2' }, screen), false)
  assert.equal(alreadyHere({ type: 'commands.run', action: 'view.tasks' }, { view: 'tasks' }), true)
  assert.equal(alreadyHere({ type: 'commands.run', action: 'view.tasks' }, screen), false)
  assert.equal(alreadyHere({ type: 'commands.run', action: 'app.settings' }, { view: 'settings', settingsPage: 'voice' }), true)
  assert.equal(alreadyHere({ type: 'settings.open', page: 'voice' }, { view: 'settings', settingsPage: 'voice' }), true)
  assert.equal(alreadyHere({ type: 'settings.open', page: 'voice' }, { view: 'settings', settingsPage: 'general' }), false)
  // A workspace command in another view is not the workspace: opening it brings the workspace to the front.
  assert.equal(alreadyHere({ type: 'workspace.open', workspaceId: 'ws1' }, { ...screen, view: 'tasks' }), false)
  // A new chat and a command are never "already".
  assert.equal(alreadyHere({ type: 'agent.launch', workspaceId: 'ws1', agent: 'claude' }, screen), false)
  assert.equal(alreadyHere({ type: 'commands.run', action: 'sidebar.left.toggle' }, screen), false)
  assert.equal(alreadyHere({ type: 'workspace.open', workspaceId: 'ws1' }, undefined), false)
}))

results.push(await check('already there: the turn answers without moving, and no question is asked', async () => {
  // "Open Settings." names a place exactly: on the Settings window already it is "here"; elsewhere it goes.
  const inSettings = await turn('Open Settings.', { screen: { view: 'settings', settingsPage: 'general' } })
  assert.equal(inSettings.kind, 'here')
  const elsewhere = await turn('Open Settings.', { screen: { view: 'terminal', focusedWorkspaceId: 'ws1' } })
  assert.equal(elsewhere.kind, 'act')
}))

// --- Replies (reply.ts): what is said.
const base: GoResult = { steps: [], totalMs: 0, utterance: 'x', result: 'action' }
results.push(await check('reply: already there, quiet off and on; a place move silent when off', () => {
  assert.equal(toReply({ ...base, alreadyThere: true, label: 'Workspaces' }).said, 'Already there')
  assert.equal(toReply({ ...base, alreadyThere: true, quiet: true, label: 'Workspaces' }).said, '')
  assert.equal(toReply({ ...base, alreadyThere: true, quiet: true, label: 'Workspaces' }).outcome, 'went')
  assert.equal(toReply({ ...base, doneKind: 'place', label: 'alpha', performed: 'opened' }).said, 'Now in alpha')
  assert.equal(toReply({ ...base, doneKind: 'place', quiet: true, label: 'alpha', performed: 'opened' }).said, '')
  // A toggle still says what was done, and a failure still says so.
  assert.equal(toReply({ ...base, doneKind: 'action', quiet: true, label: 'Toggle workspaces sidebar' }).said, 'Done Toggle workspaces sidebar')
  assert.equal(toReply({ ...base, result: 'none', spoken: 'Nothing to go back to', quiet: true }).said, 'Nothing to go back to')
  assert.equal(toReply({ ...base, result: 'none', steps: [] }).said, "I couldn't find that")
}))

results.push(await check('reply: a choice asks which, with the names', () => {
  const r = toReply({ ...base, result: 'none', choose: { question: 'Did you mean Big Boss or Governor?', choices: ['Big Boss', 'Governor'] } })
  assert.equal(r.outcome, 'none')
  assert.equal(r.said, 'Did you mean Big Boss or Governor?')
  assert.deepEqual(r.choices, ['Big Boss', 'Governor'])
}))

// --- Home chats and new chats (shortcut.ts), on the fixture's map.
results.push(await check('home chat: several bots ask which; one answers', () => {
  const homes = homeChats(map).map((h) => h.name).sort()
  assert.deepEqual(homes, ['opus-rule-generation', 'snowstorm-mcp'])
  const sc = shortcutFor(map, 'Home chat.')
  assert.ok(sc?.kind === 'choose')
  if (sc?.kind === 'choose') {
    assert.equal(sc.question, 'Did you mean opus-rule-generation or snowstorm-mcp?')
    assert.deepEqual(sc.choices, ['opus-rule-generation', 'snowstorm-mcp'])
  }
  assert.equal(orNames(['A', 'B', 'C']), 'A, B or C')
  assert.equal(orNames(['A', 'B']), 'A or B')
  assert.equal(preAnswer(map, 'home chat')?.choose, true)
  assert.ok(!preAnswer(map, 'go to the voice mode chat')?.choose)
}))

results.push(await check('new chat: in a workspace by its name, or a project; never "open chat"', () => {
  const w = wsOf('opus-rule-generation')
  const node = newChatShortcut(map, 'start a chat in opus-rule-generation')
  assert.equal(node?.action?.type, 'agent.launch')
  if (node?.action?.type === 'agent.launch') {
    assert.equal(node.action.workspaceId, w.id)
    assert.equal(node.label, 'New chat in snomed/snomed-ct-entity-linking (opus-rule-generation)')
  }
  assert.equal(newChatShortcut(map, 'new chat in tools/picopedia')?.id, `new:${fx.snapshot.projects.find((p) => p.name === 'tools/picopedia')!.id}`, 'a project: its own new-chat leaf')
  assert.equal(newChatShortcut(map, 'open chat in opus-rule-generation'), null, 'open is not a new chat')
  assert.equal(newChatShortcut(map, 'start a chat in nothing-of-that-name'), null)
  assert.equal(newChatShortcut(map, 'Open chat user interface.'), null)
}))

// --- Open without a chat (open-chat.ts) and the app-history seam (backend.ts).
results.push(await check('open without a chat: the setting, and when a workspace has one', () => {
  assert.equal(openChatMode('offer'), 'offer')
  assert.equal(openChatMode('start'), 'start')
  assert.equal(openChatMode(undefined), 'open')
  assert.equal(openChatMode('terminal'), 'open', 'anything else is the default: just open')
  assert.equal(hasNoChat({ tabs: [{ kind: 'terminal' }] }), true)
  assert.equal(hasNoChat({ tabs: [{ kind: 'terminal' }, { kind: 'chat' }] }), false)
  assert.equal(hasNoChat(null), false, 'unknown tabs: nothing is offered')
}))

results.push(await check('app history: used only when the host has both moves', () => {
  assert.equal(appHistoryUsable(() => false), false)
  assert.equal(appHistoryUsable((m) => m === 'navigation.back'), false)
  assert.equal(appHistoryUsable((m) => m === 'navigation.back' || m === 'navigation.forward'), false, 'history is needed for the labels too')
  assert.equal(appHistoryUsable((m) => m.startsWith('navigation.')), true)
}))

// --- Confirm rule for undoable actions (turn.ts asksFirst), and the words that never reach the model.
results.push(await check('confirm: undoable with a clear lead goes; irreversible always asks; threshold 0 off', () => {
  const close = [{ confidence: 0.4, runnerUp: 0.1 }]
  assert.equal(asksFirst(close, 'undoable', 0.6), false, '0.4 is 4x the runner-up')
  assert.equal(asksFirst([{ confidence: 0.4, runnerUp: 0.3 }], 'undoable', 0.6), true, 'not clearly ahead')
  assert.equal(asksFirst([{ confidence: 0.9 }], 'safe', 0.6), false)
  assert.equal(asksFirst([{ confidence: 0.9 }], 'irreversible', 0.6), true)
  assert.equal(asksFirst([{ confidence: 0.1, runnerUp: 0.05 }], 'undoable', 0), false, 'threshold 0 turns it off')
  assert.equal(riskOf({ type: 'commands.run', action: 'sidebar.left.toggle' }).risk, 'undoable')
}))

results.push(await check('toggle sidebar: the workspaces sidebar, at once, with no question', async () => {
  for (const u of ['toggle sidebar', 'Toggle the sidebar.']) {
    const p = await turn(u, { ask: neverAsk })
    assert.equal(p.kind, 'act', u)
    if (p.kind === 'act') assert.deepEqual(p.node.action, { type: 'commands.run', action: 'sidebar.left.toggle' }, u)
  }
}))

results.push(await check('turn: history words, home chats and new chats never ask the model', async () => {
  for (const u of ['go back twice', 'Go forward.', 'Home chat.', 'start a chat in opus-rule-generation', 'Open Settings.']) {
    const p = await turn(u, { ask: neverAsk })
    assert.notEqual(p.kind, 'confirm', u)
    if (u === 'go back twice') assert.deepEqual(p.kind === 'history' ? p.cmd : null, { dir: 'back', steps: 2 })
    if (u === 'Go forward.') assert.equal(p.kind, 'history')
    if (u === 'Home chat.') assert.equal(p.kind, 'choose')
    if (u.startsWith('start a chat')) assert.equal(p.kind, 'act')
  }
}))

// Orca Dev feat/more-actions: the new runnable actions, by their natural names, at once; the risk classes.
results.push(await check('more actions: named exactly, at once; force reload and updates ask first', async () => {
  const named: [string, string][] = [
    ['open connectors in the right sidebar', 'sidebar.panel.botConnectors'],
    ['open agents in right sidebar', 'sidebar.panel.vault'],
    ['show runs', 'view.automationsRuns'],
    ['review workspace', 'workspaceCleanup.review'],
    ['collapse all projects', 'sidebar.projects.collapseAll'],
    ['zoom in', 'zoom.in'],
    ['force reload', 'app.forceReload'],
    ['check for updates', 'app.checkForUpdates']
  ]
  for (const [u, cmd] of named) {
    const sc = shortcutFor(map, u)
    assert.ok(sc?.kind === 'node', `${u} is named exactly`)
    if (sc?.kind === 'node') assert.equal(sc.node.id, `cmd:${cmd}`, u)
  }
  assert.equal(riskOf({ type: 'commands.run', action: 'app.forceReload' }).risk, 'irreversible')
  assert.equal(riskOf({ type: 'commands.run', action: 'app.checkForUpdates' }).risk, 'irreversible')
  assert.equal(riskOf({ type: 'commands.run', action: 'zoom.in' }).risk, 'safe')
  // Test 4 (point 16): the question says plainly that a yes is wanted.
  for (const [u, question] of [['force reload', 'Confirm: force reload?'], ['check for updates', 'Confirm: run check for updates?']] as const) {
    const p = await turn(u, { ask: neverAsk })
    assert.equal(p.kind, 'confirm', u)
    if (p.kind === 'confirm') assert.equal(p.pending.question, question, u)
  }
  assert.equal(riskOf({ type: 'commands.run', action: 'sidebar.panel.botConnectors' }).risk, 'safe')
}))

console.log(`third live test specs: ${n} checks ok (${results.length} groups)`)
