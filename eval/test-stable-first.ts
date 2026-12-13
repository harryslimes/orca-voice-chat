// Stable-first menus (perf/stable-first, extended by perf/visible-block): the root's stable options
// (views, groups, pins) and the recent block come first, so the decision server's prompt cache covers
// them. This turn's tail (retrieved shortcuts, a pending answer, Undo, Go back) comes after the other
// blocks, and "None" is last. The request says how many leading options are stable (cache_boundary_after).
// blocks.ts and eval/test-blocks.ts hold the rest of the block rules.
//   node --experimental-strip-types eval/test-stable-first.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BACK_ID, emptyHistory, offerBack, placeOf, record as recordPlace } from '../src/nav/history.ts'
import { emptyJournal, record, withUndo } from '../src/nav/undo.ts'
import { buildMap, APP_VIEW_IDS, CONTROL_NONE, withAnswer, type NavPrompt, type Snapshot } from '../src/nav/map.ts'
import { buildRequest, optionsFor, withShortcuts, type DecisionConfig } from '../src/nav/decide.ts'
import { retriever } from '../src/nav/retrieve.ts'
import type { UsageStats } from '../src/nav/usage.ts'
import type { Catalog } from '../src/nav/catalog.ts'

const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const T0 = 1_000_000
const cfg: DecisionConfig = { protocol: 'jev', url: 'http://unused', model: 'm' }
const prompt: NavPrompt = { promptId: 'p1', kind: 'approval', title: 'Run npm test', options: [{ id: 'allow', label: 'Allow' }, { id: 'deny', label: 'Deny' }], allowsText: false }

for (const budget of [26, 52]) {
  const base = buildMap(fx.snapshot, fx.catalog, { maxOptions: budget, now: 0 })
  const stable = base.stable!
  assert.deepEqual(base.nodes.root.children, [...stable, ...(base.recent ?? [])], `no tail on a fresh map at ${budget}`)

  // Views first, in the app rail's order.
  const views = [...APP_VIEW_IDS].filter((id) => stable.includes(id))
  assert.deepEqual(stable.slice(0, views.length), views, `views first at ${budget}`)

  // A turn: a pending answer, Undo, Go back, and retrieved shortcuts, as worker.ts and run.ts assemble them.
  const [a, b] = fx.snapshot.workspaces
  const stack = recordPlace(recordPlace(emptyHistory(), placeOf({ workspaceId: a.id, workspaceName: a.name }), T0), placeOf({ workspaceId: b.id, workspaceName: b.name }), T0 + 1)
  const turn = (utterance: string) => {
    const withBack = offerBack(base, stack, T0 + 2)
    const withAns = withAnswer(withBack, 'Voice mode chat', 'orca-1', prompt)
    const withUn = withUndo(withAns, record(emptyJournal(), { id: 'u1', what: 'close the ports panel', at: T0, inverse: { kind: 'command', command: 'sidebar.ports.toggle' } }).entries[0])
    return withShortcuts(withUn, utterance, retriever(withUn)).map
  }
  const t1 = turn('show me the ports')
  const t2 = turn('open the voice chat workspace')
  const o1 = optionsFor(t1, t1.rootId, 0)
  const o2 = optionsFor(t2, t2.rootId, 0)

  // The boundary: the root and recent blocks are stable, and the same from turn to turn.
  const lead = o1.filter((o) => o.block === 'root' || o.block === 'recent').length
  assert.equal(lead, stable.length + (base.recent ?? []).length, `boundary after the stable part at ${budget}`)
  assert.deepEqual(o1.slice(0, lead).map((o) => [o.id, o.text]), o2.slice(0, lead).map((o) => [o.id, o.text]), `same stable options across turns at ${budget}`)
  assert.ok(o1.slice(lead).every((o) => o.block !== 'root' && o.block !== 'recent'), `nothing stable after the boundary at ${budget}`)

  // Tail order: shortcuts, the pending answer, Undo, Go back; then "None" last.
  const tailIds = o1.filter((o) => o.block === 'tail').map((o) => o.id)
  const rank = (id: string) => (id === BACK_ID ? 3 : id.startsWith('undo:') ? 2 : id === 'menu:answer' ? 1 : 0)
  assert.deepEqual(tailIds.map(rank), [...tailIds.map(rank)].sort((x, y) => x - y), `tail order at ${budget}`)
  assert.equal(tailIds[tailIds.length - 1], BACK_ID, `Go back is last at ${budget}`)
  assert.ok(tailIds.includes('undo:u1') && tailIds.includes('menu:answer'), `undo and answer offered at ${budget}`)
  assert.equal(o1[o1.length - 1].id, CONTROL_NONE, 'None is last')
  assert.ok(o1.length <= budget, `fits ${budget}: ${o1.length}`)

  // The request carries the boundary.
  const req = buildRequest(cfg, 'show me the ports', t1, [t1.rootId], o1)
  assert.equal(req.cache_boundary_after, lead, `request boundary at ${budget}`)
}

// Usage picks what is shown; it does not reorder. The same map twice gives the same order, and two maps that
// differ only in usage list the options they share in the same order.
// Heavy use of the last few workspaces and two commands: their groups and pins would move up under a usage sort.
const ids = [...fx.snapshot.workspaces.slice(-3).map((w) => `ws:${w.id}`), ...[...APP_VIEW_IDS].slice(0, 2)]
const usage: UsageStats = { v: 1, counts: Object.fromEntries(ids.map((id, i) => [id, { n: 50 - i, t: T0 }])) }
const plain = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, usage: null, now: 0 })
assert.deepEqual(plain.stable, buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, usage: null, now: 0 }).stable, 'the same map gives the same order')
const used = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, usage, now: 0 })
const shared = (xs: string[], ys: string[]) => xs.filter((x) => ys.includes(x))
assert.deepEqual(shared(plain.stable!, used.stable!), shared(used.stable!, plain.stable!), 'shared stable options keep their order')

console.log('stable-first menus: ok')
