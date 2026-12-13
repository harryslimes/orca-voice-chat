// Unit checks for the budget specs (NAVMAP-BUDGET.md §6, B1-B3, B7):
//   node --experimental-strip-types eval/test-budget.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { chooseCollapsed, normalize, type Group } from '../src/nav/budget.ts'
import { navigate, withShortcuts, type DecisionConfig } from '../src/nav/decide.ts'
import { buildMap, type Snapshot } from '../src/nav/map.ts'
import { retriever } from '../src/nav/retrieve.ts'
import { HALF_LIFE_MS, leafWeights, recordUse } from '../src/nav/usage.ts'
import type { Catalog } from '../src/nav/catalog.ts'

// B1: decay and weights.
const now = 1_000 * HALF_LIFE_MS
const u = recordUse(null, 'x:a', now - HALF_LIFE_MS)
const snap0: Snapshot = { orcaVersion: '1', projects: [], workspaces: [], focused: null, chats: [] }
const w = leafWeights(['x:a', 'x:b'], snap0, u, now)
assert.ok(Math.abs(w.get('x:a')! - (0.05 + 0.5)) < 1e-9, 'a use one half-life ago counts 0.5')
assert.equal(w.get('x:b'), 0.05, 'an unknown id weighs the base prior')
assert.ok(!('x:a' in recordUse(u, 'x:b', now + 20 * HALF_LIFE_MS).counts), 'decayed counts are pruned')

// B2: parts.
const ctx = { weight: () => 1, label: (id: string) => id }
const big: Group = { id: 'g', label: 'G', items: Array.from({ length: 600 }, (_, i) => `l${String(i).padStart(3, '0')}`), source: 'live' }
const n = normalize(big, 14, ctx)
const check = (g: Group): void => {
  assert.ok(g.items.length <= 14, `${g.id} has ${g.items.length}`)
  for (const it of g.items) if (typeof it !== 'string') check(it)
}
check(n)
const n2 = normalize({ ...big, items: [...big.items].reverse() }, 14, ctx)
assert.deepEqual(JSON.stringify(n2), JSON.stringify(n), 'part ids and contents do not depend on input order')

// B3: the light group collapses before a heavy one of the same size; the largest first under uniform weights.
const grp = (id: string, k: number): Group => ({ id, label: id, items: Array.from({ length: k }, (_, i) => `${id}:${i}`), source: 'live' })
const heavy = grp('heavy', 10)
const light = grp('light', 10)
const root: Group = { id: 'r', label: 'r', items: [heavy, light], source: 'live' }
const weighted = { weight: (id: string) => (id === 'heavy:0' ? 50 : 1), label: (id: string) => id }
assert.deepEqual([...chooseCollapsed(root, 12, weighted)].map((g) => g.id), ['light'])
const small = grp('small', 3)
const large = grp('large', 12)
assert.deepEqual([...chooseCollapsed({ id: 'r', label: 'r', items: [small, large], source: 'live' }, 10, ctx)].map((g) => g.id), ['large'])

// B7: shortcuts never push the root past the budget; beam "Back" returns to where it came from.
const fx = JSON.parse(readFileSync(new URL('./synthetic-300.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
for (const budget of [16, 26, 52]) {
  const m = buildMap(fx.snapshot, fx.catalog, { maxOptions: budget, now: 0 })
  const { map } = withShortcuts(m, 'go to the lunar comet', retriever(m))
  assert.ok(map.nodes.root.children!.length + 1 <= budget, `root fits ${budget}`)
}
const m = buildMap(fx.snapshot, fx.catalog, { maxOptions: 26, now: 0 })
const cfg: DecisionConfig = { protocol: 'jev', url: 'x', model: 'x' }
let call = 0
const outcome = await navigate(
  m,
  'um',
  async (req) => {
    call++
    const keys = Object.keys(req.questions.next.criteria)
    const text = (k: string) => req.questions.next.criteria[k]
    const menuKeys = keys.filter((k) => text(k).startsWith('Menu:'))
    // 1: unsure between two menus -> beam. 2: Back. 3: None.
    if (call === 1) return { answers: { next: { choice: menuKeys[0], confidence: 0.3, probabilities: { [menuKeys[0]]: 0.3, [menuKeys[1]]: 0.3 } } }, latencyMs: 0 }
    if (call === 2) return { answers: { next: { choice: keys.find((k) => text(k).startsWith('Back'))! } }, latencyMs: 0 }
    return { answers: { next: { choice: keys.find((k) => text(k).startsWith('None'))! } }, latencyMs: 0 }
  },
  cfg,
  { beamBelow: 0.5 }
)
assert.deepEqual(outcome.steps.map((s) => s.menu), ['root', 'menu:beam', 'root'])
assert.equal(outcome.result, 'none')
console.log('budget specs: ok')
