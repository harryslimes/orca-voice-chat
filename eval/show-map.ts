// Prints a map's menus as an indented tree: node --experimental-strip-types eval/show-map.ts [budget] [retrievalSlots] [fixture.json]
import { readFileSync } from 'node:fs'
import { buildMap, type Snapshot } from '../src/nav/map.ts'
import type { Catalog } from '../src/nav/catalog.ts'
const [budget = '52', slots, file = new URL('./fixture.json', import.meta.url).pathname] = process.argv.slice(2)
const fx = JSON.parse(readFileSync(file, 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const now = Math.max(...fx.snapshot.workspaces.map((w) => w.lastActivityAt ?? 0))
const m = buildMap(fx.snapshot, fx.catalog, { maxOptions: Number(budget), retrievalSlots: slots === undefined ? undefined : Number(slots), now })
const walk = (id: string, d: number): void => {
  const n = m.nodes[id]
  if (n.kind !== 'menu') return
  console.log(`${'  '.repeat(d)}${n.label} [${n.children!.length}]: ${n.children!.filter((c) => m.nodes[c].kind === 'action').map((c) => m.nodes[c].label).slice(0, 12).join(' | ')}`)
  for (const c of n.children!) walk(c, d + 1)
}
walk('root', 0)
