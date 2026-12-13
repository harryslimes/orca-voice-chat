// Unit checks for the fourth live test (2026-12-13): go back first time (a waiting question no longer swallows
// the request; more ways to say it; the log line and the landing name, app-walk.ts), the confirmation words
// and question (confirm-words.ts, confirm.ts), the host actions by the words (host-actions.ts), the sidebar
// commands of feat/test4-host (commands-test4.ts), voice-nav's own panel (own-panel.ts) and a bot's home chat
// (bots.ts). Offline and deterministic.
//   node --experimental-strip-types eval/test-test4.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { historyCommand } from '../src/nav/steps.ts'
import { answerOf, isNewRequest } from '../src/nav/confirm-words.ts'
import { questionFor } from '../src/nav/confirm.ts'
import { CANT_YET, hostIntentOf, projectByName, wordsFirst } from '../src/nav/host-actions.ts'
import { ownPanelNode } from '../src/nav/own-panel.ts'
import { isBotWorkspace } from '../src/nav/bots.ts'
import { homeChats, shortcutFor } from '../src/nav/shortcut.ts'
import { expectedIndex, historyText, walkApp } from '../src/nav/app-walk.ts'
import { planTurn, emptyState, type TurnInput, type TurnState } from '../src/nav/turn.ts'
import { buildMap, type NavMap, type Snapshot } from '../src/nav/map.ts'
import { riskOf } from '../src/nav/risk.ts'
import { toReply } from '../src/nav/reply.ts'
import type { AppHistory } from '../src/nav/backend.ts'
import type { DecisionResponse } from '../src/nav/decide.ts'
import type { Catalog } from '../src/nav/catalog.ts'

let n = 0
const check = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn()
  n++
  void name
}

const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const map: NavMap = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, now: 0 })
/** The 1.11 capture without the feat/test4-host commands: an Orca that lacks them. */
const oldSnap: Snapshot = { ...fx.snapshot, commands: fx.snapshot.commands?.filter((c) => !/^sidebar\.(serverGroups|chats|groupBy|sortBy)\./.test(c.id)) }
const oldMap: NavMap = buildMap(oldSnap, fx.catalog, { maxOptions: 52, now: 0 })
const projectId = (name: string) => fx.snapshot.projects.find((p) => p.name === name)!.id

const cfg = { protocol: 'jev' as const, url: 'x', model: 'm' }
const neverAsk = async (): Promise<DecisionResponse> => {
  throw new Error('the model is not asked')
}
const T0 = 1_000_000
const ALL = () => true
const NONE = () => false
const turn = (utterance: string, extra: Partial<TurnInput> = {}) =>
  planTurn({ map, utterance, now: T0, state: emptyState(), cfg, ask: neverAsk, confirmBelow: 0.6, hostHas: ALL, ...extra })

// --- Point 12: go back worked only the second time. The audit of the owner's run shows the failed first
// tries never reached navigation.back: a question was waiting ("Run check for updates?", "Did you mean ...?",
// "Start a chat there?"), and the go back was spent as its "no". Now a request said instead of an answer runs.
await check('a go back while a question waits runs at once, and drops the question', async () => {
  const asked = await turn('check for updates')
  assert.equal(asked.kind, 'confirm')
  const state = asked.state as TurnState
  for (const u of ['go back', 'Go back.', 'go back a step', 'Go back to the previous workspace.']) {
    const p = await turn(u, { state, now: T0 + 1_000 })
    assert.equal(p.kind, 'history', u)
    assert.equal(p.state.pending, null, u)
  }
  // A new place while the question waits: navigated, not cancelled.
  const open = await turn('open appearance settings', { state, now: T0 + 1_000 })
  assert.equal(open.kind, 'act')
  // Neither an answer nor a request: still cancels (the model says no).
  const no = await turn('hmm what was that', { state, now: T0 + 1_000, ask: async () => ({ answers: { next: { choice: '', noul: 0.1 } }, latencyMs: 0 }) })
  assert.equal(no.kind, 'cancel')
})

await check('more ways to say go back', () => {
  for (const u of ['go back a step', 'go back one step', 'Go back to the previous workspace.', 'previous workspace', "let's go back", 'can you go back', 'go backwards', 'step back', 'go back to the last page', 'Now in OpenResearcher main. Go back.'])
    assert.deepEqual(historyCommand(u), { dir: 'back', steps: 1 }, u)
  for (const u of ['previous tab', 'go back a lot', 'back up the database', "don't go back to settings", 'go back to the tasks view']) assert.equal(historyCommand(u), null, u)
})

// --- Point 12, the log line, and point 13: the landing names the project and the workspace.
await check('app walk: one log line with the history, the chosen entry and the result; the landing as direct navigation names it', async () => {
  const before: AppHistory = {
    entries: [
      { kind: 'workspace', label: 'main', available: true, workspaceId: 'w-or' },
      { kind: 'workspace', label: 'gone', available: false, workspaceId: 'w-gone' },
      { kind: 'workspace', label: 'main', available: true, workspaceId: 'w-alpha' }
    ],
    index: 2,
    canGoBack: true,
    canGoForward: false
  }
  assert.equal(expectedIndex(before, { dir: 'back', steps: 1 }), 0, 'a gone entry is skipped')
  assert.equal(expectedIndex(before, { dir: 'forward', steps: 1 }), null)
  const labels: Record<string, string> = { 'w-or': 'OpenResearcher (main)', 'w-alpha': 'Alpha (main)' }
  const labelOf = (e: { workspaceId?: string | null; label: string }) => labels[e.workspaceId ?? ''] ?? e.label
  assert.equal(historyText(before, labelOf), '[0 OpenResearcher (main)] [1~ gone] [*2 Alpha (main)] back=true fwd=false')
  const lines: string[] = []
  let front = 'w-alpha'
  const call = async (method: string): Promise<unknown> => {
    if (method === 'navigation.history') return before
    front = 'w-or'
    return { moved: 1, history: { ...before, index: 0, canGoForward: true } }
  }
  const r = await walkApp({ call, focused: async () => front, labelOf, log: (l) => lines.push(l) }, { dir: 'back', steps: 1 })
  assert.equal(r?.label, 'OpenResearcher (main)', 'not "main"')
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^back 1: history \[0 OpenResearcher \(main\)\].*chose 0; navigation\.back moved 1 to 0; in front after \d+ ms$/)
  const said = toReply({ steps: [], totalMs: 0, result: 'action', utterance: 'go back', dryRun: false, doneKind: 'place', label: r!.label })
  assert.equal(said.said, 'Now in OpenResearcher (main)')
  // Nothing that way: null, and the line says so.
  const none = await walkApp({ call: async (m) => (m === 'navigation.history' ? { ...before, index: 0, canGoBack: false } : { moved: 0, history: { ...before, index: 0, canGoBack: false } }), focused: async () => 'w-or', labelOf, log: (l) => lines.push(l) }, { dir: 'back', steps: 1 })
  assert.equal(none, null)
  assert.match(lines[1], /chose none; navigation\.back moved 0 to 0; nothing$/)
})

// --- Points 16 to 18: the question, and the words that answer it.
await check('the question says Confirm: and the action; confirm, yes, affirmative, go ahead, do it; cancel, no, stop', async () => {
  const p = await turn('check for updates')
  assert.equal(p.kind === 'confirm' ? p.pending.question : '', 'Confirm: run check for updates?')
  assert.equal(questionFor(map.nodes['cmd:app.forceReload'], 'irreversible'), 'Confirm: force reload?')
  for (const u of ['confirm', 'Confirm.', 'confirmed', 'yes', 'Yes, please.', 'yeah', 'affirmative', 'Affirmative.', 'go ahead', 'do it', 'Do it.', 'OK, confirm.']) assert.equal(answerOf(u), 'yes', u)
  for (const u of ['cancel', 'Cancel.', 'no', 'No.', 'stop', 'Stop!', 'never mind', 'no, cancel']) assert.equal(answerOf(u), 'no', u)
  for (const u of ['go back', 'open settings', 'what']) assert.equal(answerOf(u), null, u)
  assert.equal(isNewRequest('go back'), true)
  assert.equal(isNewRequest('hmm what was that'), false)
  const state = p.state as TurnState
  const yes = await turn('confirm', { state, now: T0 + 1_000 })
  assert.equal(yes.kind, 'act', 'confirm runs it, with no model')
  const stop = await turn('stop', { state, now: T0 + 1_000 })
  assert.deepEqual(stop.kind === 'cancel' ? stop.why : stop.kind, 'declined')
})

// --- Points 4 to 7: a project's actions and the theme, by the words, never a place.
await check('collapse, expand, hide, show and remove a project; change the theme', async () => {
  const cases: [string, string, Record<string, string | boolean>][] = [
    ['collapse voice chat', 'project.setCollapsed', { projectId: projectId('voice-chat'), collapsed: true }],
    ['Collapse the voice-chat project.', 'project.setCollapsed', { projectId: projectId('voice-chat'), collapsed: true }],
    ['expand tensorfold', 'project.setCollapsed', { projectId: projectId('tensorfold'), collapsed: false }],
    ['hide project voice chat', 'project.setHidden', { projectId: projectId('voice-chat'), hidden: true }],
    ['show project voice chat', 'project.setHidden', { projectId: projectId('voice-chat'), hidden: false }],
    ['remove project tensorfold', 'project.remove', { projectId: projectId('tensorfold') }],
    ['delete the tensorfold project', 'project.remove', { projectId: projectId('tensorfold') }],
    ['hide project snowstorm', 'project.setHidden', { projectId: projectId('snomed/snowstorm'), hidden: true }],
    ['change theme to light', 'appSettings.set', { key: 'theme', value: 'light' }],
    ['switch to dark mode', 'appSettings.set', { key: 'theme', value: 'dark' }],
    ['set the theme to system', 'appSettings.set', { key: 'theme', value: 'system' }],
    ['light mode', 'appSettings.set', { key: 'theme', value: 'light' }]
  ]
  for (const [u, method, params] of cases) {
    const p = await turn(u)
    assert.equal(p.kind, 'act', u)
    const a = p.kind === 'act' ? p.node.action : undefined
    assert.deepEqual(a?.type === 'host.call' ? [a.method, a.params] : null, [method, params], u)
  }
  // Remove opens Orca's own dialog, which asks first: one confirmation, not two.
  assert.equal(riskOf({ type: 'host.call', method: 'project.remove', params: {}, done: '' }).risk, 'safe')
  // Not a project's action: panels, the sidebar, all projects, an unknown name.
  for (const u of ['collapse all projects', 'hide the ports panel', 'collapse the chats', 'show project settings', 'collapse nothing-like-this', 'show me the ports']) {
    const w = wordsFirst(map, u, ALL)
    assert.ok(!w || !('node' in w) || w.node.action?.type !== 'host.call' || w.node.id.startsWith('panel:'), u)
  }
  assert.equal(hostIntentOf('show the voice chat workspace'), null, '"show X" is a place unless "project" is said')
  assert.deepEqual(projectByName(map, 'voice chat'), { id: projectId('voice-chat'), name: 'voice-chat' })
})

await check('on the Appearance page, "change theme to light" changes the theme: no "Already there"', async () => {
  const p = await turn('change theme to light', { screen: { view: 'settings', settingsPage: 'appearance' } })
  assert.equal(p.kind, 'act')
  assert.equal(p.kind === 'act' ? p.node.id : '', 'host:theme:light')
})

await check('until the host has them: "I can\'t do that by voice yet", and nothing moves', async () => {
  for (const u of ['collapse voice chat', 'remove project tensorfold', 'change theme to light', 'open voice nav in the sidebar']) {
    const p = await turn(u, { hostHas: NONE })
    assert.deepEqual(p.kind === 'say' ? p.text : p.kind, CANT_YET, u)
  }
  // Hide is host API 1.9: it works on its own.
  const hide = await turn('hide project voice chat', { hostHas: (m) => m === 'project.setHidden' })
  assert.equal(hide.kind, 'act')
  // The sidebar commands, on an Orca that does not list them.
  for (const u of ['group by status', 'sort by recent', 'ungroup', 'collapse server groups', 'expand chats']) {
    const p = await turn(u, { map: oldMap, hostHas: NONE })
    assert.deepEqual(p.kind === 'say' ? p.text : p.kind, CANT_YET, u)
  }
  const reply = toReply({ steps: [], totalMs: 0, result: 'none', utterance: 'x', dryRun: false, spoken: CANT_YET })
  assert.equal(reply.said, CANT_YET)
})

// --- Points 1 to 3 (host feat/test4-host): the sidebar commands by their natural names.
await check('group by, sort by, server groups and chats, named exactly', () => {
  const named: [string, string][] = [
    ['group by PR status', 'sidebar.groupBy.pr-status'],
    ['group by status', 'sidebar.groupBy.workspace-status'],
    ['group workspaces by project', 'sidebar.groupBy.repo'],
    ['ungroup', 'sidebar.groupBy.none'],
    ['sort by recent', 'sidebar.sortBy.recent'],
    ['sort by name', 'sidebar.sortBy.name'],
    ['sort by agent activity', 'sidebar.sortBy.smart'],
    ['sort workspaces by project', 'sidebar.sortBy.repo'],
    ['sort manually', 'sidebar.sortBy.manual'],
    ['collapse server groups', 'sidebar.serverGroups.collapseAll'],
    ['expand servers', 'sidebar.serverGroups.expandAll'],
    ['collapse projects by server', 'sidebar.serverGroups.collapseAll'],
    ['expand chats', 'sidebar.chats.expand'],
    ['expand the chats in the sidebar', 'sidebar.chats.expand'],
    ['collapse the chats', 'sidebar.chats.collapse']
  ]
  for (const [u, id] of named) {
    assert.equal(wordsFirst(map, u, ALL), null, u)
    const sc = shortcutFor(map, u)
    assert.equal(sc?.kind === 'node' ? sc.node.id : null, `cmd:${id}`, u)
    assert.equal(riskOf({ type: 'commands.run', action: id }).risk, 'safe', id)
  }
})

// --- Point 14: voice-nav's own panel, now the Voice panel's Navigation section.
await check('"open voice nav in the sidebar" opens the Voice panel', async () => {
  for (const u of ['open voice nav in the sidebar', 'Open voice nav in sidebar.', 'show the voice nav panel', 'voice nav panel', 'open voice navigation']) {
    const node = ownPanelNode(u)
    assert.ok(node, u)
    const a = node!.action
    assert.deepEqual(a?.type === 'host.call' ? [a.method, a.params] : null, ['plugin.openPanel', { pluginKey: 'local.voice-chat', panelId: 'voice' }], u)
  }
  for (const u of ['open voice chat', 'open the voice settings', 'voice panel: pin on']) assert.equal(ownPanelNode(u), null, u)
  const p = await turn('open voice nav in the sidebar')
  assert.equal(p.kind, 'act')
})

// --- Point 8: "open home chat" with no chat titled Home in the map: the bot's workspace, which opens on it.
await check('home chat: a chat titled Home first, else the bot\'s workspace', () => {
  assert.equal(isBotWorkspace({ kind: 'folder', path: '/home/x/.orca/bots/big-boss' }), true)
  assert.equal(isBotWorkspace({ kind: 'folder', path: '/home/x/.local/share/orca-viewer/config/orca/bots/governor/' }), true)
  assert.equal(isBotWorkspace({ kind: 'worktree', path: '/home/x/.orca/bots/big-boss' }), false)
  assert.equal(isBotWorkspace({ kind: 'folder', path: '/home/x/projects/bots' }), false)
  // The fixture has two chats titled Home: a question.
  assert.equal(shortcutFor(map, 'open home chat')?.kind, 'choose')
  // A paired server's bot: its chats are not read, so its workspace is the home chat.
  const bot = { id: 'bot-1', name: 'Big Boss', kind: 'folder' as const, project: null, projectId: null, path: '/srv/orca/bots/big-boss', branch: null }
  const snap: Snapshot = { ...fx.snapshot, chats: fx.snapshot.chats.filter((c) => !/home/i.test(c.label)), tabs: fx.snapshot.tabs?.filter((t) => !/home/i.test(t.label)), workspaces: [...fx.snapshot.workspaces, bot as unknown as Snapshot['workspaces'][number]] }
  // The capture's own bot (Governor desk, ~/.orca/bots/governor-desk) is one too: two bots, a question.
  const two = buildMap(snap, fx.catalog, { maxOptions: 52, now: 0 })
  assert.deepEqual(homeChats(two).map((h) => h.name).sort(), ['Big Boss', 'Governor desk'])
  assert.equal(shortcutFor(two, 'open home chat')?.kind, 'choose')
  const m = buildMap({ ...snap, workspaces: snap.workspaces.filter((w) => w.name !== 'Governor desk') }, fx.catalog, { maxOptions: 52, now: 0 })
  assert.deepEqual(homeChats(m).map((h) => h.name), ['Big Boss'])
  for (const u of ['open home chat', 'Home chat.', 'go to the home chat']) {
    const sc = shortcutFor(m, u)
    assert.equal(sc?.kind === 'node' ? sc.node.id : null, 'ws:bot-1', u)
  }
})

console.log(`fourth live test specs: ${n} checks ok`)
