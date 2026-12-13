// Option blocks (perf/visible-block, src/blocks.ts): the order of a step's options, the cache boundary
// the request carries, the budget's overflow order, the visible-now block on screen, the recent block,
// and the one-time expansion of a group when the root says "None". No server: the fake answers by the
// criteria it is sent.
//   node --experimental-strip-types eval/test-blocks.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildMap, CONTROL_BACK, CONTROL_NONE, type Snapshot } from '../src/nav/map.ts'
import { buildRequest, navigate, optionsFor, plausibleGroup, withShortcuts, type DecisionConfig, type DecisionRequest, type DecisionResponse, type Option } from '../src/nav/decide.ts'
import { fitBlocks, visibleIds, type Blocks, type Screen } from '../src/nav/blocks.ts'
import { retriever } from '../src/nav/retrieve.ts'
import { BACK_ID } from '../src/nav/history.ts'

const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: any }
const cfg: DecisionConfig = { protocol: 'jev', url: 'http://unused', model: 'm' }
const base = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, retrievalSlots: 16, now: 0 })
const focused = fx.snapshot.focused!.workspaceId
const terminal: Screen = { view: 'terminal', focusedWorkspaceId: focused, tabIds: fx.snapshot.tabs!.map((t) => t.tabId) }
const settings: Screen = { view: 'settings', settingsPage: 'appearance' }
const RANK: Record<Option['block'], number> = { root: 0, recent: 1, visible: 2, submenu: 3, tail: 4, none: 5 }
const count = (os: Option[], b: Option['block']) => os.filter((o) => o.block === b).length
/**
 * A fake decision server: picks the option that holds `target` (directly, or the menu that holds it), else None.
 * With `noneFirst`, its first answer is None whatever the list.
 */
const oracle = (target: string | null, noneFirst = false) => {
  let asked = 0
  return async (req: DecisionRequest): Promise<DecisionResponse> => {
    const keys = Object.entries(req.questions.next.criteria)
    const noneKey = keys.find(([, t]) => t.startsWith('None of these'))![0]
    let choice = noneKey
    if (target && !(noneFirst && asked++ === 0)) choice = keys.find(([, t]) => t.includes(`: ${labelOf(target)}`))?.[0] ?? keys.find(([, t]) => t.startsWith('Menu:') && t.includes(labelOf(target)))?.[0] ?? noneKey
    return { answers: { next: { choice } }, latencyMs: 1 }
  }
}
const labelOf = (id: string): string => base.nodes[id]?.label ?? id

// 1. Block order: root, recent, visible, submenu, tail, then None; keys are by position.
{
  const t = withShortcuts(base, 'open the snowstorm project', retriever(base)).map
  for (const scr of [undefined, terminal, settings]) {
    const o = optionsFor(t, t.rootId, 0, scr)
    const ranks = o.map((x) => RANK[x.block])
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), `blocks in order (${scr?.view ?? 'no screen'})`)
    assert.equal(o[o.length - 1].id, CONTROL_NONE, 'None is last')
    assert.ok(o.length <= 52, `fits 52: ${o.length}`)
    assert.deepEqual(o.map((x) => x.key), o.map((_, i) => `o${i}`), 'keys by position')
  }
  // The tail after the visible block: retrieved shortcuts, then Undo-style controls are not needed here.
  assert.ok(count(optionsFor(t, t.rootId, 0, terminal), 'tail') >= 1, 'a retrieved shortcut is in the tail')
}

// 2. The root block and recent block are the same from turn to turn and screen to screen.
{
  const a = optionsFor(base, base.rootId, 0, terminal).filter((o) => o.block === 'root' || o.block === 'recent')
  const b = optionsFor(base, base.rootId, 0, settings).filter((o) => o.block === 'root' || o.block === 'recent')
  assert.deepEqual(a.map((o) => o.id), b.map((o) => o.id), 'root and recent blocks do not depend on the screen')
  assert.deepEqual(a.map((o) => o.id), [...(base.stable ?? []), ...(base.recent ?? [])].filter((id) => a.some((o) => o.id === id)), 'root block, then recent block')
}

// 3. Boundary: after the root and recent blocks; after the visible block too when it is unchanged since the last request.
{
  const o = optionsFor(base, base.rootId, 0, terminal)
  const lead = count(o, 'root') + count(o, 'recent')
  assert.equal(buildRequest(cfg, 'x', base, [base.rootId], o).cache_boundary_after, lead, 'boundary after blocks 1-2')
  assert.equal(buildRequest(cfg, 'x', base, [base.rootId], o, true).cache_boundary_after, lead + count(o, 'visible'), 'boundary after blocks 1-3 when unchanged')
  assert.ok(lead > 0 && lead < o.length, 'the boundary is inside the list')
  assert.equal(o[lead].block === 'visible' || o[lead].block === 'submenu' || o[lead].block === 'tail' || o[lead].block === 'none', true, 'what follows the boundary is not stable')
  // A submenu: the boundary is still after the root and recent blocks, never after its own children.
  const sub = base.nodes[base.rootId].children!.find((id) => base.nodes[id].kind === 'menu' && (base.nodes[id].children?.length ?? 0) > 2)!
  const so = optionsFor(base, sub, 1, terminal)
  assert.equal(buildRequest(cfg, 'x', base, [base.rootId, sub], so).cache_boundary_after, count(so, 'root') + count(so, 'recent'), 'submenu boundary')
  assert.equal(so[so.length - 1].id, CONTROL_NONE, 'None last under a submenu too')
  assert.ok(so.some((o) => o.block === 'submenu' && o.id === CONTROL_BACK), 'Back is in the submenu block')
}

// 4. Overflow: the tail shrinks first, then the visible block, then the recent block, then the root block's least-used entries.
{
  const weight = (id: string) => ({ a: 1, b: 2, c: 3 })[id] ?? 0
  const blocks = (over: Partial<Blocks>): Blocks => ({ root: [], recent: [], visible: [], submenu: [], tail: [], ...over })
  const ids = (n: number, p: string) => Array.from({ length: n }, (_, i) => `${p}${i}`)
  const total = (b: Blocks) => b.root.length + b.recent.length + b.visible.length + b.submenu.length + b.tail.length + 1

  // Two over: two retrieved shortcuts go, nothing else.
  let f = fitBlocks(blocks({ root: ids(30, 'r'), recent: ids(10, 'n'), visible: ids(4, 'v'), tail: [...ids(8, 's'), 'menu:answer', 'undo:u', BACK_ID] }), 52, weight)
  assert.equal(total(f), 52)
  assert.equal(f.tail.filter((x) => x.startsWith('s')).length, 4, 'four shortcuts dropped (8 + 3 controls + 10 + 20 + 4 + None = 56)')
  assert.equal(f.visible.length, 4)
  assert.equal(f.root.length + f.recent.length, 40)

  // The tail goes first (its shortcut, then its controls from the end), then the visible block from its end.
  f = fitBlocks(blocks({ root: ids(30, 'r'), recent: ids(10, 'n'), visible: ids(12, 'v'), tail: ['s0', 'menu:answer', BACK_ID] }), 52, weight)
  assert.deepEqual(f.tail, [], 'the tail goes before the visible block')
  assert.deepEqual(f.visible, ids(11, 'v'), 'visible shrinks from its end, by the one slot still over')
  assert.equal(total(f), 52)

  // With the visible block gone, the recent block gives way before the root block, least-used first.
  f = fitBlocks(blocks({ root: ['r0', 'r1', 'r2'], recent: ['n0', 'n1', 'n2'], submenu: ['x'] }), 7, (id) => (id === 'n0' ? 0 : id === 'r0' ? 9 : 5))
  assert.deepEqual(f.recent, ['n1', 'n2'], 'the least-used recent entry goes first')
  assert.deepEqual(f.root, ['r0', 'r1', 'r2'], 'root untouched while recent can give')
  f = fitBlocks(blocks({ root: ['r0', 'r1', 'r2'], recent: [], submenu: ['x'] }), 3, (id) => (id === 'r0' ? 9 : id === 'r1' ? 0 : 5))
  assert.deepEqual(f.root, ['r0'], 'root: the least-used entries go first')

  // A submenu is never dropped, and None is never dropped: the list gives up everything else.
  f = fitBlocks(blocks({ root: ids(20, 'r'), recent: ids(10, 'n'), visible: ids(5, 'v'), submenu: ids(50, 'm'), tail: ['s0', BACK_ID] }), 52, weight)
  assert.equal(f.submenu.length, 50, 'submenu intact')
  assert.equal(total(f), 52, 'fits with None')
  assert.equal(f.root.length + f.recent.length + f.visible.length + f.tail.length, 1, 'only one slot left for the rest')

  // A map without a budget is not fitted at all.
  const legacy = buildMap(fx.snapshot, fx.catalog, { strategy: 'legacy', now: 0 })
  assert.ok(optionsFor(legacy, legacy.rootId, 0).length > 52, 'no budget, no fit')
}

// 5. The visible-now block: with Settings open, its pages are on the root list (the target is one step away).
{
  const v = visibleIds(base, settings)
  assert.ok(v.includes('settings:general') && v.includes('settings:appearance'), 'Settings pages are visible')
  assert.ok(!base.nodes[base.rootId].children!.includes('settings:general'), 'not on the root without the screen')
  const o = optionsFor(base, base.rootId, 0, settings)
  assert.ok(o.some((x) => x.id === 'settings:general' && x.block === 'visible'), 'general is a visible-now option at the root')
  // A tab of the focused workspace, while the workspace is in front.
  assert.ok(visibleIds(base, terminal).every((id) => id.startsWith('tab:')), 'the workspace view shows its tabs')
  // Visible targets are not repeated in the root or recent blocks.
  const ov = optionsFor(base, base.rootId, 0, terminal)
  const earlier = new Set(ov.filter((o) => o.block === 'root' || o.block === 'recent').map((o) => o.id))
  assert.equal(ov.filter((o) => o.block === 'visible' && earlier.has(o.id)).length, 0, 'no visible option repeats blocks 1-2')
  // The sidebar: the focused project's workspaces, when it is open.
  const sb = visibleIds(base, { ...terminal, leftSidebarOpen: true })
  assert.ok(sb.length > visibleIds(base, terminal).length, 'the open sidebar adds the project list')
}

// 6. The recent block: the most recently used workspaces and projects, sorted by name, after the root block.
{
  const recent = base.recent ?? []
  assert.ok(recent.length >= 1, 'a recent block')
  assert.ok(recent.every((id) => id.startsWith('ws:') || id.startsWith('proj:')), 'workspaces and projects')
  const names = recent.map((id) => base.nodes[id].label)
  assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })), 'sorted by name')
  assert.deepEqual(base.nodes.root.children, [...(base.stable ?? []), ...recent], 'root children: the root block, then the recent block')
  const o = optionsFor(base, base.rootId, 0, terminal)
  assert.ok(o.filter((x) => x.block === 'recent').every((x) => x.text.endsWith('(recently used)')), 'recent options say so')
}

// 7. Expansion: the root says None, the retriever names a group that holds a plausible leaf: that group opens once.
{
  // A workspace inside "All workspaces" that the root does not offer.
  const offeredAtRoot = new Set(optionsFor(base, base.rootId, 0).map((o) => o.id))
  // A workspace directly under "All workspaces" (not in a project's group), so one opening of the group offers it.
  const target = (base.nodes['menu:workspaces'].children ?? []).find((id) => id.startsWith('ws:') && !offeredAtRoot.has(id))!
  assert.ok(target, 'a target inside a group')
  const utterance = `open the ${base.nodes[target].label}`
  const r = retriever(base)
  assert.equal(plausibleGroup(base, base.rootId, [], utterance, r) !== null, true, 'the retriever names a group')
  const expanded = await navigate(base, utterance, oracle(target, true), cfg, { retriever: r, maxSteps: 5 })
  assert.equal(expanded.result, 'action', 'the group opened once, and the target was reached')
  assert.equal(expanded.nodeId, target)
  assert.ok(expanded.steps.length >= 2, 'the expansion costs a step')
  const plain = await navigate(base, utterance, oracle(target, true), cfg, { maxSteps: 5 })
  assert.equal(plain.result, 'none', 'without a retriever the root gives up')
}

// 8. The cache boundary across requests: the second request of the same screen covers the visible block.
{
  const seen: { prefix?: string } = {}
  const bounds: number[] = []
  const ask = async (req: DecisionRequest) => {
    bounds.push(req.cache_boundary_after ?? -1)
    return oracle(null)(req)
  }
  await navigate(base, 'something', ask, cfg, { screen: terminal, seen, maxSteps: 2 })
  await navigate(base, 'something else', ask, cfg, { screen: terminal, seen, maxSteps: 2 })
  await navigate(base, 'something else', ask, cfg, { screen: settings, seen, maxSteps: 2 })
  const t = optionsFor(base, base.rootId, 0, terminal)
  const rootRecent = count(t, 'root') + count(t, 'recent')
  assert.equal(bounds.length, 3)
  assert.equal(bounds[0], rootRecent, 'first request: blocks 1-2')
  assert.equal(bounds[1], rootRecent + count(t, 'visible'), 'same screen again: blocks 1-3')
  assert.equal(bounds[2], rootRecent, 'a new screen: blocks 1-2 only')
}

console.log('option blocks: ok')
