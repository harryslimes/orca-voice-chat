// Unit checks for the navigation history (src/history.ts): push, dedupe, the cursor walk, the
// reset, a missing place, and the one back option at the root.
//   node --experimental-strip-types eval/test-history.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BACK_ID, ORCA_BACK_CMD, WALK_MS, backTarget, emptyHistory, goBack, isPlainBack, liveIds, offerBack, placeOf, record, samePlace, settle, type Location, type NavHistory, type Place } from '../src/nav/history.ts'
import { VIEW_COMMANDS } from '../src/nav/map.ts'
import { buildMap, leaves, type Snapshot } from '../src/nav/map.ts'
import { withShortcuts } from '../src/nav/decide.ts'
import { retriever } from '../src/nav/retrieve.ts'
import type { Catalog } from '../src/nav/catalog.ts'

const at = (label: string): Place => ({ keys: [`ws:${label}`], ws: label, label, action: { type: 'workspace.open', workspaceId: label } })
const names = (h: NavHistory): string[] => h.places.map((p) => p.label)
const ALL = new Set(['ws:A', 'ws:B', 'ws:C', 'ws:D'])
const T0 = 1_000_000

// Push: the newest place is on top, and `pos` is where the person is.
let h = emptyHistory()
h = record(h, at('A'), T0)
h = record(h, at('B'), T0 + 1)
h = record(h, at('C'), T0 + 2)
assert.deepEqual(names(h), ['C', 'B', 'A'])
assert.equal(h.pos, 0)

// Dedupe: the same place as the current one is not pushed; a repeat further down is a new visit.
assert.deepEqual(names(record(h, at('C'), T0 + 3)), ['C', 'B', 'A'], 'consecutive duplicate skipped')
h = record(h, at('A'), T0 + 4)
assert.deepEqual(names(h), ['A', 'C', 'B', 'A'], 'a place seen before is pushed again')

// The cursor walk: back moves down the stack and pushes nothing.
h = emptyHistory()
h = record(h, at('A'), T0)
h = record(h, at('B'), T0 + 1)
h = record(h, at('C'), T0 + 2)
let g = goBack(h, ALL, T0 + 3)!
assert.equal(g.place.label, 'B', 'first back goes to the previous place')
assert.deepEqual(names(g.h), ['C', 'B', 'A'], 'a back move pushes nothing')
g = goBack(g.h, ALL, T0 + 10_000)!
assert.equal(g.place.label, 'A', 'a second back within 60 s walks one further')
assert.deepEqual(names(g.h), ['C', 'B', 'A'])
// Past the oldest of three, the walk wraps to the newest ("Back to the start"), and goes on from there.
const wrapped = goBack(g.h, ALL, T0 + 11_000)!
assert.equal(wrapped.place.label, 'C', 'the walk wraps to the newest place')
assert.equal(wrapped.wrap, true)
assert.equal(wrapped.h.pos, 0)
assert.deepEqual(names(wrapped.h), ['C', 'B', 'A'], 'a wrap pushes nothing')
assert.equal(goBack(wrapped.h, ALL, T0 + 11_500)!.place.label, 'B', 'and the walk goes on down from the newest')

// A report of the place the person is already at (an event) does not end the walk.
let w = emptyHistory()
w = record(w, at('A'), T0)
w = record(w, at('B'), T0 + 1)
const walked = goBack(w, ALL, T0 + 2)!.h // at A, the cursor is there
const reported = record(walked, at('A'), T0 + 3)
assert.equal(reported.pos, 1, 'the place at the cursor is not a new visit')
assert.equal(reported.backAt, T0 + 2, 'and the walk is still on')
assert.deepEqual(names(reported), ['B', 'A'])

// Reset: any other navigation puts the new place on top and forgets what was ahead of the cursor.
let r = emptyHistory()
r = record(r, at('A'), T0)
r = record(r, at('B'), T0 + 1)
r = record(r, at('C'), T0 + 2)
r = goBack(r, ALL, T0 + 3)!.h // at B
r = record(r, at('D'), T0 + 4)
assert.deepEqual(names(r), ['D', 'B', 'A'], 'C is ahead of B and is forgotten')
assert.equal(r.pos, 0)
assert.equal(backTarget(r, ALL, T0 + 4)?.place.label, 'B')

// Reset after 60 s idle: the walk ends where the person is; "go back" is relative to there.
let idle = emptyHistory()
idle = record(idle, at('A'), T0)
idle = record(idle, at('B'), T0 + 1)
idle = record(idle, at('C'), T0 + 2)
const back1 = goBack(idle, ALL, T0 + 3)!
assert.equal(backTarget(back1.h, ALL, T0 + 3 + WALK_MS)?.place.label, 'A', 'within 60 s of the last back, the walk goes on')
const expired = settle(back1.h, T0 + 3 + WALK_MS + 1)
assert.deepEqual(names(expired), ['B', 'A'], 'after 60 s idle, what was ahead of B is forgotten')
assert.equal(expired.pos, 0)
assert.equal(goBack(back1.h, ALL, T0 + 3 + WALK_MS + 1)!.place.label, 'A', 'the next back goes from B to A')

// A missing place is skipped, and dropped when walked past.
let m = emptyHistory()
m = record(m, at('A'), T0)
m = record(m, at('B'), T0 + 1)
m = record(m, at('C'), T0 + 2)
const noB = new Set(['ws:A', 'ws:C'])
assert.equal(backTarget(m, noB, T0 + 3)?.place.label, 'A', 'B is gone: the target is A')
const skipped = goBack(m, noB, T0 + 3)!
assert.deepEqual(names(skipped.h), ['C', 'A'], 'B is dropped from the stack')
assert.equal(skipped.h.pos, 1)
assert.equal(goBack(skipped.h, new Set(['ws:C']), T0 + 4), null, 'with no live place further back, there is nothing to go to')

// A place that is only live through its workspace (a tab) is found while the workspace is.
const tabPlace: Place = { keys: ['tab:t1', 'ws:A'], ws: 'A', label: 'A · Terminal 1', action: { type: 'tabs.activate', tabId: 't1', workspaceId: 'A' } }
assert.equal(backTarget(record(record(emptyHistory(), tabPlace, T0), at('B'), T0 + 1), new Set(['ws:A']), T0 + 2)?.place.label, 'A · Terminal 1')

// A location: the active tab, or the chat of it, or the workspace when Orca reports no tabs.
assert.equal(placeOf({ workspaceId: 'W', workspaceName: 'voice', tab: { tabId: 'x', kind: 'chat', label: 'Voice mode chat', agentSessionId: 'S' } }).keys[0], 'chat:S')
assert.equal(placeOf({ workspaceId: 'W', workspaceName: 'voice', tab: { tabId: 'x', kind: 'chat', label: 'Voice mode chat', agentSessionId: 'S' } }).label, 'voice · Voice mode chat')
assert.equal(placeOf({ workspaceId: 'W', workspaceName: 'voice', tab: { tabId: 'x', kind: 'terminal', label: 'Terminal 1', agentSessionId: null } }).label, 'voice · Terminal 1')
assert.equal(placeOf({ workspaceId: 'W', workspaceName: 'voice' }).label, 'voice')

// The root option: one extra option, first, labelled with where it goes; it fits the budget.
const fx = JSON.parse(readFileSync(new URL('./synthetic-300.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
for (const budget of [26, 52]) {
  const base = buildMap(fx.snapshot, fx.catalog, { maxOptions: budget, now: 0 })
  const ws = fx.snapshot.workspaces[0]
  const ws2 = fx.snapshot.workspaces[1]
  // A tab in the first workspace, then the second workspace: back goes to the tab (a workspace and its own tab are one spot).
  const stack = record(record(emptyHistory(), placeOf({ workspaceId: ws.id, workspaceName: ws.name, tab: { tabId: 'q', kind: 'terminal', label: 'Terminal 1', agentSessionId: null } }), T0), placeOf({ workspaceId: ws2.id, workspaceName: ws2.name }), T0 + 1)
  // The tab place is not in this map (only the focused workspace's tabs are); its workspace is, so it is still there.
  assert.ok(liveIds(base).has(`ws:${ws.id}`))
  const withB = offerBack(base, stack, T0 + 2)
  const root = withB.nodes.root.children!
  assert.equal(root[0], BACK_ID, `back first at budget ${budget}`)
  assert.equal(root.filter((c) => c === BACK_ID).length, 1, 'exactly one back option')
  assert.ok(root.length + 1 <= budget, `root fits ${budget}: ${root.length + 1} options`)
  assert.equal(withB.nodes[BACK_ID].label, `Go back to: ${ws.name} · Terminal 1`)
  // No place to go back to: the map is unchanged.
  assert.equal(offerBack(base, emptyHistory(), T0), base)
}

// While Go back is offered, Orca's own back command leaves the root where it is also in its group (a pin
// or a shortcut), but a sole copy stays: nothing else would reach it.
{
  const fx1 = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
  const base = buildMap(fx1.snapshot, fx1.catalog, { maxOptions: 52, now: 0 })
  assert.ok(!base.nodes.root.children!.includes(ORCA_BACK_CMD), 'in its group here, not a root option')
  const pinnedRoot = { ...base, nodes: { ...base.nodes, root: { ...base.nodes.root, children: [...base.nodes.root.children!, ORCA_BACK_CMD] } } }
  const stack = record(record(emptyHistory(), placeOf({ workspaceId: fx1.snapshot.workspaces[0].id, workspaceName: 'a' }), T0), placeOf({ workspaceId: fx1.snapshot.workspaces[1].id, workspaceName: 'b' }), T0 + 1)
  const withB = offerBack(pinnedRoot, stack, T0 + 2)
  const { map } = withShortcuts(withB, 'go back to where I was before', retriever(withB))
  assert.equal(map.nodes.root.children![0], BACK_ID)
  assert.ok(!map.nodes.root.children!.includes(ORCA_BACK_CMD), 'the pinned copy leaves the root')
  assert.ok(leaves(map).includes(ORCA_BACK_CMD), 'and it stays reachable through its group')
  // The synthetic map at 52 has Orca's back as its only copy, at the root: it stays.
  const syn = JSON.parse(readFileSync(new URL('./synthetic-300.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
  const sole = buildMap(syn.snapshot, syn.catalog, { maxOptions: 52, now: 0 })
  assert.ok(sole.nodes.root.children!.includes(ORCA_BACK_CMD))
  const soleBack = offerBack(sole, stack, T0 + 2)
  assert.ok(soleBack.nodes.root.children!.includes(ORCA_BACK_CMD), 'a sole copy stays')
}


// Wrap: needs three live places; with two, going back past the oldest would bounce between them.
{
  let four = emptyHistory()
  for (const [i, x] of ['A', 'B', 'C', 'D'].entries()) four = record(four, at(x), T0 + i)
  const oldest = goBack(four, new Set(['ws:A', 'ws:B', 'ws:C', 'ws:D']), T0 + 5)!
  assert.equal(oldest.place.label, 'C')
  const atA = { ...four, pos: 3 }
  const wrap = backTarget(atA, new Set(['ws:A', 'ws:B', 'ws:C', 'ws:D']), T0 + 5)!
  assert.equal(wrap.place.label, 'D', 'wrap to the newest')
  assert.equal(wrap.wrap, true)
  assert.equal(backTarget({ ...emptyHistory(), places: [at('B'), at('A')], pos: 1 }, ALL, T0)?.place.label, undefined, 'two places: no wrap')
  // Wrap skips a gone newest place.
  const dead = (p: Place) => p.keys[0] !== 'ws:D'
  const alive = goBack({ ...four, pos: 3 }, dead, T0 + 5)!
  assert.equal(alive.place.label, 'C', 'the newest place that is still there')
  // The title of the option says so.
  const map = buildMap(JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')).snapshot, JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')).catalog, { maxOptions: 52, now: 0 })
  const wrapped2 = offerBack(map, { ...four, pos: 3 }, T0 + 5, new Set(['ws:A', 'ws:B', 'ws:C', 'ws:D']))
  assert.equal(wrapped2.nodes[BACK_ID].label, 'Back to the start: D')
}

// A gone place is skipped against the host's own lists, not the map: a predicate decides.
{
  const tabGone = (p: Place) => p.keys[0] !== 'tab:t1'
  const h = record(record(emptyHistory(), tabPlace, T0), at('B'), T0 + 1)
  assert.equal(backTarget(h, tabGone, T0 + 2), null, 'the closed tab is not offered')
}

// --- The owner's live sequences (2026-12-13). The history follows where the person is, however they got
// there: the worker reads the location (workspace, tab, and ui.readState's view and Settings page) on every
// tab or workspace event and every second, and records it with record(). Here, the same locations in order.
{
  const names2 = { settings: (p: string) => ({ general: 'Settings', appearance: 'Appearance settings', input: 'Input & Editing settings', notifications: 'Notifications settings', chat: 'Chat UI settings' })[p] ?? p, view: (v: string) => ({ tasks: 'Tasks', activity: 'Activity' })[v] ?? v }
  const here = (loc: Location) => placeOf(loc, VIEW_COMMANDS, names2)
  const desk: Location = { workspaceId: 'desk', workspaceName: 'Governor desk', tab: { tabId: 'c1', kind: 'chat', label: 'Voice mode chat', agentSessionId: 'S1' }, view: 'terminal' }
  const deskNoTab: Location = { workspaceId: 'desk', workspaceName: 'Governor desk', view: 'terminal' }
  const gen: Location = { workspaceId: 'gen', workspaceName: 'generation-interface', view: 'terminal' }
  const settings = (page: string): Location => ({ ...desk, view: 'settings', settingsPage: page })
  const live = new Set(['ws:desk', 'chat:S1', 'ws:gen', 'settings:general', 'settings:appearance', 'settings:input', 'settings:notifications', 'settings:chat', 'view:tasks'])
  const steps = (locs: Location[], t0 = T0): NavHistory => locs.reduce((h, loc, i) => record(h, here(loc), t0 + i), emptyHistory())

  // 1. In Governor desk's chat (after generation-interface), "Open settings" by voice or by a click: Settings shows its
  //    General page. "Go back" goes to the chat in Governor desk, not to generation-interface.
  let h1 = steps([gen, desk, settings('general')])
  assert.deepEqual(names(h1), ['Settings', 'Governor desk · Voice mode chat', 'generation-interface'], 'Settings is a place')
  const b1 = goBack(h1, live, T0 + 10)!
  assert.equal(b1.place.label, 'Governor desk · Voice mode chat', 'back from Settings: where the person was before it')
  // Going there, Orca reports the workspace before its tab: neither ends the walk or pushes a place.
  h1 = record(record(b1.h, here(deskNoTab), T0 + 11), here(desk), T0 + 12)
  assert.equal(h1.pos, 1, 'the walk is still at Governor desk')
  assert.equal(goBack(h1, live, T0 + 13)!.place.label, 'generation-interface', 'a second back goes one further')

  // 2. Settings pages picked by clicks are places: Appearance, Input & Editing, Notifications, then back, back, back.
  let h2 = steps([desk, settings('general'), settings('appearance'), settings('input'), settings('notifications')])
  const walk: string[] = []
  for (let i = 0; i < 4; i++) {
    const b = goBack(h2, live, T0 + 20 + i)!
    walk.push(b.place.label)
    h2 = record(b.h, b.place, T0 + 20 + i) // the move lands where it said: not a new visit
  }
  assert.deepEqual(walk, ['Input & Editing settings', 'Appearance settings', 'Settings', 'Governor desk · Voice mode chat'])

  // 3. A view opened from the rail (Tasks) is a place; back from it goes to the workspace.
  const h3 = steps([desk, { ...desk, view: 'tasks' }])
  assert.equal(here({ ...desk, view: 'tasks' }).keys[0], 'view:tasks')
  assert.equal(h3.places[0].action.type === 'commands.run' && h3.places[0].action.action, 'view.tasks', 'reopened by its command')
  assert.equal(goBack(h3, live, T0 + 30)!.place.label, 'Governor desk · Voice mode chat')

  // 4. A tab picked in the same workspace is a move; the workspace seen closer (its tab) is not.
  const t2: Location = { ...desk, tab: { tabId: 't2', kind: 'terminal', label: 'Terminal 2', agentSessionId: null } }
  assert.equal(steps([deskNoTab, desk]).places.length, 1, 'a workspace, then its tab: one place')
  assert.equal(steps([desk, t2]).places.length, 2, 'another tab: a new place')
  assert.ok(samePlace(here(deskNoTab), here(desk)) && !samePlace(here(desk), here(t2)))
}

// A plain "go back" is taken from the words: it goes at once, with no question.
for (const t of ['Go back.', 'go back', 'Navigate back.', 'back', 'Go back again.', 'Orca, go back.', 'Okay, go back please', 'go back to where I was before', 'previous place']) assert.ok(isPlainBack(t), t)
for (const t of ['go back to the voice chat workspace', 'go back to settings', 'background', 'open the back end project', 'back up the database']) assert.ok(!isPlainBack(t), t)

console.log('history specs: ok')
