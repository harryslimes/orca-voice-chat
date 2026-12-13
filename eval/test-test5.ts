// Unit checks for the fifth live test (2026-12-13): "Open tools/picopedia" opened the project's main checkout,
// and "Open chat in tools/picopedia" started a new chat there, though its worktree had a chat. The live
// snapshot had no chats and no activity times for any paired server's workspace (workspace.list gives them no
// status; tabs.list and agents.list see none of their chats), so bestWorkspace fell back to list order: main.
// The CLI's per-server lists now fill both in (snapshot.ts), a worktree wins a tie over the primary checkout
// (map-names.ts), and "open the chat in X" opens a chat already there (shortcut.ts). Plus "new workspace in X"
// (new-workspace.ts). Offline and deterministic.
//   node --experimental-strip-types eval/test-test5.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildMap, bestWorkspace, type NavMap, type Snapshot, type SnapWorkspace } from '../src/nav/map.ts'
import { mergeRuntimeChats, mergeRuntimeTimes, type CliChat } from '../src/nav/snapshot.ts'
import { shortcutFor } from '../src/nav/shortcut.ts'
import type { Catalog } from '../src/nav/catalog.ts'
import { createWorkspaceArgs, newWorkspaceIntent, newWorkspaceNode, pairedProject, workspaceName } from '../src/nav/new-workspace.ts'
import { planTurn, emptyState } from '../src/nav/turn.ts'
import { riskOf } from '../src/nav/risk.ts'
import type { DecisionResponse } from '../src/nav/decide.ts'

const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }

// The live shape: a paired server's project with its main checkout and one worktree, listed main first.
const ENV = '3b0c7053'
const REPO = '3ecd6760'
const PID = `runtime:${ENV}|${REPO}`
const MAIN = `${PID}::/home/jc/Projects/tools/picopedia`
const WT = `${PID}::/home/jc/orca/workspaces/picopedia/nudibranch`
const hostRows = (): SnapWorkspace[] => [
  { id: MAIN, name: 'master', kind: 'worktree', project: 'tools/picopedia', projectId: PID, path: '/home/jc/Projects/tools/picopedia', branch: 'master', lastActivityAt: null, server: 'paired server' },
  { id: WT, name: 'generation-interface', kind: 'worktree', project: 'tools/picopedia', projectId: PID, path: '/home/jc/orca/workspaces/picopedia/nudibranch', branch: 'jc/voice-mode-spoken-replies', lastActivityAt: null, server: 'paired server' },
  // A project with no chat anywhere, and a folder workspace (a bot) on the same server.
  { id: `runtime:${ENV}|r2::/home/jc/quiet`, name: 'main', kind: 'worktree', project: 'quiet', projectId: `runtime:${ENV}|r2`, path: '/home/jc/quiet', branch: 'main', lastActivityAt: null, server: 'paired server' },
  { id: `runtime:${ENV}|r2::/home/jc/quiet-wt`, name: 'quiet-feature', kind: 'worktree', project: 'quiet', projectId: `runtime:${ENV}|r2`, path: '/home/jc/quiet-wt', branch: 'feature', lastActivityAt: null, server: 'paired server' },
  { id: `runtime:${ENV}|folder:2ea5`, name: 'Big Boss', kind: 'folder', project: null, projectId: null, path: '/home/jc/.orca/bots/governor-desk', branch: null, lastActivityAt: null, server: 'paired server' }
]
// What the server's CLI lists: its own ids, activity times, and the chats.
const cliWs: SnapWorkspace[] = [
  { id: `${REPO}::/home/jc/Projects/tools/picopedia`, name: 'master', kind: 'worktree', project: 'tools/picopedia', projectId: REPO, path: '/home/jc/Projects/tools/picopedia', branch: 'master', lastActivityAt: 1_000, environment: ENV },
  { id: `${REPO}::/home/jc/orca/workspaces/picopedia/nudibranch`, name: 'generation-interface', kind: 'worktree', project: 'tools/picopedia', projectId: REPO, path: '/home/jc/orca/workspaces/picopedia/nudibranch', branch: 'x', lastActivityAt: 2_000, environment: ENV },
  { id: 'folder:2ea5', name: 'Big Boss', kind: 'folder', project: null, projectId: 'folder:2ea5', path: '/home/jc/.orca/bots/governor-desk', branch: null, lastActivityAt: 3_000, environment: ENV }
]
const cliChats: CliChat[] = [
  { workspaceId: `${REPO}::/home/jc/orca/workspaces/picopedia/nudibranch`, sessionId: 'pico-chat', label: '[Voice mode: I am talking…', environment: ENV, at: 2_500 },
  { workspaceId: 'folder:2ea5', sessionId: 'boss-home', label: 'Big Boss', environment: ENV, at: 3_500 },
  // Another server's chat of a workspace this desktop doesn't list: left out.
  { workspaceId: 'gone::/x', sessionId: 'gone', label: 'Gone', environment: 'other', at: 1 }
]

const snapWith = (workspaces: SnapWorkspace[], chats: Snapshot['chats']): Snapshot => ({
  ...fx.snapshot,
  projects: [...fx.snapshot.projects.filter((p) => p.name !== 'tools/picopedia'), { id: PID, name: 'tools/picopedia' }, { id: `runtime:${ENV}|r2`, name: 'quiet' }],
  workspaces: [...fx.snapshot.workspaces.filter((w) => w.project !== 'tools/picopedia'), ...workspaces],
  chats: [...fx.snapshot.chats.filter((c) => !String(c.workspaceId).includes('picopedia')), ...chats],
  focused: fx.snapshot.focused && { ...fx.snapshot.focused, workspaceId: fx.snapshot.workspaces[0].id },
  tabs: []
})
const build = (s: Snapshot): NavMap => buildMap(s, fx.catalog, { maxOptions: 52, now: 0 })
const target = (map: NavMap, id: string): string | undefined => {
  const a = map.nodes[id]?.action
  return a && 'workspaceId' in a ? (a.workspaceId ?? undefined) : undefined
}

// --- The bug, as the owner met it: no chats, no times. Even then the worktree wins over the main checkout.
{
  const map = build(snapWith(hostRows(), []))
  assert.equal(target(map, `proj:${PID}`), WT, 'no times, no chats: a worktree over the primary checkout')
  assert.equal(target(map, `new:${PID}`), WT)
}

// --- The CLI's lists fill in the times and the chats, by the host's ids.
const rows = hostRows()
mergeRuntimeTimes(rows, { ws: cliWs })
assert.deepEqual(rows.map((r) => r.lastActivityAt), [1_000, 2_000, null, null, 3_000])
const chats: Snapshot['chats'] = []
const seen = new Set<string>()
mergeRuntimeChats(rows, chats, seen, { ws: cliWs, chats: cliChats })
assert.deepEqual(
  chats.map((c) => [c.workspaceId, c.sessionId, c.at]),
  [
    [WT, 'pico-chat', 2_500],
    [`runtime:${ENV}|folder:2ea5`, 'boss-home', 3_500]
  ]
)
// A chat a tab already listed is kept as the tab named it, with its time learnt.
{
  const fromTab: Snapshot['chats'] = [{ workspaceId: WT, sessionId: 'pico-chat', label: 'Tab label' }]
  mergeRuntimeChats(rows, fromTab, new Set(['pico-chat']), { ws: cliWs, chats: cliChats })
  assert.equal(fromTab[0].label, 'Tab label')
  assert.equal(fromTab[0].at, 2_500)
}

const map = build(snapWith(rows, chats))

// --- 1. "Open tools/picopedia": the project leaf, which opens the worktree with the chat.
for (const u of ['Open tools/picopedia', 'open tools picopedia', 'go to the tools/picopedia project']) {
  const sc = shortcutFor(map, u)
  assert.equal(sc?.kind === 'node' && sc.node.id, `proj:${PID}`, u)
}
assert.equal(target(map, `proj:${PID}`), WT)
// Main is more recent than the worktree, but the worktree has the chat: it still wins.
{
  const r = hostRows()
  r[0].lastActivityAt = 9_000
  r[1].lastActivityAt = 2_000
  assert.equal(target(build(snapWith(r, [{ workspaceId: WT, sessionId: 'c', label: 'c' }])), `proj:${PID}`), WT)
}

// --- 2. "Open chat in tools/picopedia": the chat already there, never a new one.
for (const u of ['Open chat in tools/picopedia', 'open the chat in tools picopedia', 'Go to the chat in the tools/picopedia project.', 'chat in tools/picopedia']) {
  const sc = shortcutFor(map, u)
  assert.ok(sc?.kind === 'node', u)
  assert.equal(sc.node.action?.type, 'chat.open', u)
  assert.equal(sc.node.id, 'chat:pico-chat', u)
}
// A workspace named by its own name, and a bot's folder workspace.
assert.equal((shortcutFor(map, 'open the chat in generation-interface') as { node: { id: string } }).node.id, 'chat:pico-chat')
assert.equal((shortcutFor(map, 'open chat in Big Boss') as { node: { id: string } }).node.id, 'chat:boss-home')
// No chat in the project: its live workspace opens; nothing is started.
{
  const sc = shortcutFor(map, 'open chat in quiet')
  assert.equal(sc?.kind === 'node' && sc.node.action?.type, 'workspace.open')
  assert.equal(sc?.kind === 'node' && sc.node.action?.type === 'workspace.open' && sc.node.action.workspaceId, `runtime:${ENV}|r2::/home/jc/quiet-wt`)
}
// With several chats in the workspace, the newest.
{
  const two = build(snapWith(rows, [...chats, { workspaceId: WT, sessionId: 'older', label: 'Older', at: 100 }, { workspaceId: WT, sessionId: 'newer', label: 'Newer', at: 9_999 }]))
  assert.equal((shortcutFor(two, 'open chat in tools/picopedia') as { node: { id: string } }).node.id, 'chat:newer')
}

// --- "New chat in tools/picopedia" still starts one, in the live workspace.
{
  const sc = shortcutFor(map, 'new chat in tools/picopedia')
  assert.equal(sc?.kind === 'node' && sc.node.action?.type, 'agent.launch')
  assert.equal(sc?.kind === 'node' && sc.node.action?.type === 'agent.launch' && sc.node.action.workspaceId, WT)
}

// --- bestWorkspace: a chat's time counts as activity.
{
  const w = (id: string, at: number | null, name = id): SnapWorkspace => ({ id, name, kind: 'worktree', path: `/${id}`, branch: null, lastActivityAt: at })
  assert.equal(bestWorkspace([w('a', 5), w('b', 1)], new Map([['a', 0], ['b', 10]])).id, 'b', 'the newest chat')
  assert.equal(bestWorkspace([w('m', null, 'main'), w('f', null, 'feature')], new Set()).id, 'f', 'a worktree over main on a tie')
  assert.equal(bestWorkspace([w('m', 9, 'main'), w('f', 1, 'feature')], new Set()).id, 'm', 'a known time still wins')
}

// --- 3. "New workspace in <project>": a new worktree with a Claude chat, asked first.
for (const [u, want] of [
  ['new workspace in tools/picopedia', { project: 'tools/picopedia', name: null }],
  ['New worktree in tools picopedia.', { project: 'tools picopedia', name: null }],
  ['create a workspace in the tools/picopedia project', { project: 'tools/picopedia', name: null }],
  ['Create a new worktree for tools/picopedia called fix search', { project: 'tools/picopedia', name: 'fix search' }],
  ['make a new workspace called fix search in tools/picopedia', { project: 'tools/picopedia', name: 'fix search' }],
  ['add a worktree to tools/picopedia', { project: 'tools/picopedia', name: null }],
  ['create a workspace', { project: null, name: null }],
  ['um can you create a new workspace please', { project: null, name: null }]
] as const) assert.deepEqual(newWorkspaceIntent(u), want, u)
for (const u of ['open the workspace in tools/picopedia', 'new chat in tools/picopedia', 'open workspaces', 'go to the generation-interface workspace', 'workspace board', 'remove project tools/picopedia'])
  assert.equal(newWorkspaceIntent(u), null, u)

assert.equal(workspaceName('Fix search!', 0), 'fix-search')
assert.match(workspaceName(null, Date.UTC(2026, 11, 13, 21, 4)), /^voice-\d{4}-\d{4}$/)
assert.deepEqual(pairedProject(PID), { environment: ENV, repoId: REPO })
assert.equal(pairedProject('local-repo'), null)
assert.deepEqual(createWorkspaceArgs({ name: 'fix-search', agent: 'claude' }, { environment: ENV, repoId: REPO }), [
  'worktree', 'create', '--name', 'fix-search', '--repo', `id:${REPO}`, '--agent', 'claude', '--surface', 'chat', '--activate', '--environment', ENV
])
{
  const r = newWorkspaceNode(map, { project: 'tools/picopedia', name: 'fix search' }, 0)
  assert.ok(r && 'node' in r)
  assert.deepEqual(r.node.action, { type: 'workspace.create', projectId: PID, project: 'tools/picopedia', name: 'fix-search', agent: 'claude' })
  assert.equal(riskOf(r.node.action!).risk, 'irreversible')
  // No project said: the one on screen; none on screen: ask which.
  const here = newWorkspaceNode(map, { project: null, name: null }, 0, WT)
  assert.ok(here && 'node' in here && here.node.action?.type === 'workspace.create' && here.node.action.projectId === PID)
  assert.ok((newWorkspaceNode(map, { project: null, name: null }, 0, null) as { cannot: string }).cannot.startsWith('Which project'))
  assert.equal(newWorkspaceNode(map, { project: 'no such project', name: null }, 0), null)
}
{
  const neverAsk = async (): Promise<DecisionResponse> => {
    throw new Error('the model is not asked')
  }
  const cfg = { protocol: 'jev' as const, url: 'x', model: 'm' }
  const p = await planTurn({ map, utterance: 'New workspace in tools/picopedia', now: 0, state: emptyState(), cfg, ask: neverAsk, confirmBelow: 0.6 })
  assert.equal(p.kind, 'confirm')
  assert.ok(p.kind === 'confirm' && p.pending.action.type === 'workspace.create')
  assert.match(p.kind === 'confirm' ? p.pending.question : '', /^Confirm: new workspace voice-\d{4}-\d{4} in tools\/picopedia, with a Claude chat\?$/)
  // "yes" runs it.
  const yes = await planTurn({ map, utterance: 'yes', now: 1_000, state: p.state, cfg, ask: neverAsk, confirmBelow: 0.6 })
  assert.equal(yes.kind === 'act' && yes.node.action?.type, 'workspace.create')
}

console.log('test-test5: ok')
