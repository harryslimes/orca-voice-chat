// Unit checks for the flat menu style (flat-map.ts): one list of leaves, no groups, filled to the max, stable views first.
//   node --experimental-strip-types eval/test-flat.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { optionsFor } from '../src/nav/decide-client.ts'
import { withShortcuts } from '../src/nav/decide.ts'
import { APP_VIEW_IDS, buildMap, leaves, staleness, type NavMap, type Snapshot } from '../src/nav/map.ts'
import { withAnswer } from '../src/nav/map.ts'
import { retriever } from '../src/nav/retrieve.ts'
import type { Catalog } from '../src/nav/catalog.ts'
import { categoryOf, LARGE, routeMap } from '../src/nav/route.ts'

type Fixture = { snapshot: Snapshot; catalog: Catalog }
const fx = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as Fixture
const big = JSON.parse(readFileSync(new URL('./synthetic-300.json', import.meta.url), 'utf8')) as Fixture

const flat = (f: Fixture, maxOptions: number): NavMap => buildMap(f.snapshot, f.catalog, { strategy: 'flat', maxOptions, now: 0 })
const actions = (m: NavMap): string[] => Object.keys(m.nodes).filter((id) => m.nodes[id].kind === 'action')

// F1: no group nodes anywhere in a flat map; the root holds only actions, within the max.
for (const max of [52, 100, 150, 255]) {
  const m = flat(fx, max)
  assert.equal(m.style, 'flat')
  assert.ok(Object.values(m.nodes).every((n) => n.kind === 'action' || n.id === m.rootId), `no group nodes at max ${max}`)
  const kids = m.nodes[m.rootId].children ?? []
  assert.ok(kids.every((id) => m.nodes[id]?.kind === 'action'), `root children are actions at max ${max}`)
  assert.ok(kids.length + 1 <= max, `root plus None fits ${max}: ${kids.length}`)
  assert.equal(m.budget?.maxOptions, max)
}

// F2: the views lead the root, in the app rail's order, and the recent block follows them.
const m52 = flat(fx, 52)
const views = [...APP_VIEW_IDS].filter((id) => m52.nodes[id])
assert.deepEqual((m52.nodes[m52.rootId].children ?? []).slice(0, views.length), views, 'views first, in rail order')
assert.ok((m52.recent?.length ?? 0) <= 8, 'recent block at most 8')

// F3: every action is a leaf from the root (so retrieval and exact names see them all); a nested map is unchanged.
assert.deepEqual(new Set(leaves(m52)), new Set(actions(m52)), 'leaves() reads every action of a flat map')
const nested = buildMap(fx.snapshot, fx.catalog, { now: 0 })
assert.equal(nested.style, undefined, 'nested maps carry no style')
assert.ok(nested.budget && nested.budget.maxOptions === 52, 'nested default stays 52')

// F4: retrieval fills the free slots, so a shortcut for a named leaf is offered at the root, and the list stays within the max.
const r = retriever(m52)
const target = actions(m52).find((id) => /^ws:/.test(id) && m52.nodes[id].label.length > 12)!
const label = m52.nodes[target].label
const { map: withSc, shortcuts } = withShortcuts(m52, label, r)
assert.ok(shortcuts.includes(target), `"${label}" is retrieved as a shortcut`)
const opts = optionsFor(withSc, withSc.rootId, 0)
assert.ok(opts.length <= 52, `options at the root: ${opts.length} within 52`)
assert.equal(opts[opts.length - 1].id, 'ctl:none', 'None is last')
assert.ok(opts.some((o) => o.id === target), 'the target is among the options')
const lastStable = Math.max(...[...views, ...(m52.recent ?? [])].map((id) => opts.findIndex((o) => o.id === id)))
assert.ok(opts.findIndex((o) => o.id === target) > lastStable, 'retrieved after the views and the recent block')

// F5: at 255 on the 300-workspace fixture, the list fills to the max with retrieved leaves, and never more.
const m255 = flat(big, 255)
const w255 = withShortcuts(m255, 'open the workspace in the snow storm project', retriever(m255)).map
const o255 = optionsFor(w255, w255.rootId, 0)
assert.ok(o255.length <= 255, `255 options at most: ${o255.length}`)
assert.ok(o255.length >= 200, `a flat 255 list fills up: ${o255.length}`)
assert.equal(new Set(o255.map((o) => o.id)).size, o255.length, 'no option is offered twice')

// F6: a pending answer in a flat list is a root option, not a group, and is kept when the list is trimmed.
const withA = withAnswer(m52, 'chat', 'sess', { promptId: 'p1', kind: 'question', title: 'Pick one', allowsText: false, options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }] })
assert.ok(!Object.values(withA.nodes).some((n) => n.id === 'menu:answer'), 'no answer group in a flat list')
assert.ok((withA.nodes[withA.rootId].children ?? []).some((id) => id.startsWith('ans:')), 'answers are root options')

// F7: a stored nested map is stale when the menu style is flat, and the reverse.
const base = { orcaVersion: m52.orcaVersion, catalogHash: m52.catalogHash }
assert.equal(staleness(nested, { ...base, style: 'flat' }), 'menu style changed')
assert.equal(staleness(m52, { ...base, style: 'nested' }), 'menu style changed')
assert.equal(staleness(m52, { ...base, style: 'flat' }), null)

// F8: two-stage routing (route.ts): the routed list holds the views and the chosen category's leaves, within the max.
const rt = routeMap(m52, 'open the snow storm light workspace', retriever(m52))
const rk = rt.map.nodes[rt.map.rootId].children ?? []
assert.ok(rk.length <= 52 - 1, `routed list fits: ${rk.length}`)
assert.ok(rk.every((id) => rt.map.nodes[id]?.kind === 'action'), 'routed list is all actions')
if (rt.category !== 'general') assert.ok(rk.slice(views.length).every((id) => categoryOf(rt.map.nodes[id]) === rt.category || (m52.recent ?? []).includes(id) || id.startsWith('ans:') || id.startsWith('undo:') || id === 'nav:back'), 'routed list holds the category')
else assert.ok(rk.every((id) => !LARGE.has(categoryOf(rt.map.nodes[id])) || (m52.recent ?? []).includes(id)), 'general list has no large category')

console.log('flat menus: ok')
