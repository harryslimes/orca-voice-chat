// test/voice-nav: Go back (history.ts) and Undo (undo.ts) offered together at the root, as go() builds
// it: offerBack, then planTurn's withUndo, then navigate's retrieval shortcuts.
//   node --experimental-strip-types eval/test-merge.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BACK_ID, emptyHistory, offerBack, placeOf, record as recordPlace } from '../src/nav/history.ts'
import { emptyJournal, record, withUndo } from '../src/nav/undo.ts'
import { riskOf } from '../src/nav/risk.ts'
import { buildMap, CONTROL_NONE, type Snapshot } from '../src/nav/map.ts'
import { optionsFor, withShortcuts } from '../src/nav/decide.ts'
import { retriever } from '../src/nav/retrieve.ts'
import type { Catalog } from '../src/nav/catalog.ts'

const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const T0 = 1_000_000
for (const budget of [26, 52]) {
  const base = buildMap(fx.snapshot, fx.catalog, { maxOptions: budget, now: 0 })
  const [a, b] = fx.snapshot.workspaces
  const stack = recordPlace(recordPlace(emptyHistory(), placeOf({ workspaceId: a.id, workspaceName: a.name }), T0), placeOf({ workspaceId: b.id, workspaceName: b.name }), T0 + 1)
  const withB = offerBack(base, stack, T0 + 2)
  const j = record(emptyJournal(), { id: 'u1', what: 'close the ports panel', at: T0, inverse: { kind: 'command', command: 'sidebar.ports.toggle' } })
  const both = withUndo(withB, j.entries[0])
  const root = both.nodes.root.children!
  assert.ok(root.includes(BACK_ID) && root.includes('undo:u1'), `both offered at ${budget}`)
  assert.ok(root.length + 1 <= budget, `root fits ${budget}: ${root.length + 1}`)
  // The back option's action is a place: safe, so it never asks first.
  assert.equal(riskOf(both.nodes[BACK_ID].action!).risk, 'safe')
  for (const said of ['go back', 'undo that', 'show me the ports']) {
    const { map } = withShortcuts(both, said, retriever(both))
    const kids = map.nodes.root.children!
    assert.ok(kids.length + 1 <= budget, `root with shortcuts fits ${budget}`)
    // The per-turn tail (decide.ts optionsFor): shortcuts, then Undo, then Go back; the stable part is before them.
    const ids = optionsFor(map, map.rootId, 0).map((o) => o.id)
    const back = ids.indexOf(BACK_ID)
    const undo = ids.indexOf('undo:u1')
    assert.ok(back > 0 && undo > 0 && undo < back, `Undo before Go back at ${budget} ("${said}")`)
    assert.equal(ids[back + 1], CONTROL_NONE, `Go back is the last option before None at ${budget} ("${said}")`)
    assert.ok(back >= (map.stable ?? []).length, `Go back is in the tail at ${budget} ("${said}")`)
  }
}
console.log('back + undo specs: ok')
