// Offline (no model): where retrieval ranks each utterance's target. node --experimental-strip-types eval/recall.ts [fixture]
import { readFileSync } from 'node:fs'
import { buildMap, type Snapshot } from '../src/nav/map.ts'
import { retriever } from '../src/nav/retrieve.ts'
import { expectedIdFor, type Case } from './cases.ts'
import type { Catalog } from '../src/nav/catalog.ts'
const file = process.argv[2] ?? new URL('./fixture.json', import.meta.url).pathname
const fx = JSON.parse(readFileSync(file, 'utf8')) as { snapshot: Snapshot; catalog: Catalog; cases?: Case[] }
const cases = fx.cases ?? (JSON.parse(readFileSync(new URL('./utterances.json', import.meta.url), 'utf8')) as Case[])
const m = buildMap(fx.snapshot, fx.catalog, { now: 0 })
const r = retriever(m)
const ranks: number[] = []
for (const c of cases) {
  const want = expectedIdFor(fx.snapshot, c.expect)
  if (!want) continue
  const all = r.rank(c.said, 10000)
  const i = all.findIndex((x) => x.id === want)
  ranks.push(i + 1)
  if (i >= 5) console.log(`rank ${i + 1}: "${c.said}" -> ${m.nodes[want].label}; top: ${all.slice(0, 3).map((x) => `${m.nodes[x.id].label} ${x.score.toFixed(2)}`).join(' | ')}`)
}
for (const k of [1, 5, 8, 16, 25]) console.log(`recall@${k}: ${ranks.filter((x) => x <= k).length}/${ranks.length}`)
// Score of the best match for "None" cases, against the targets' own scores: where minScore should sit.
const noneTop = cases.filter((c) => c.expect.none).map((c) => r.rank(c.said, 1)[0]?.score ?? 0)
const hitScores = cases.filter((c) => !c.expect.none).map((c) => r.rank(c.said, 10000).find((x) => x.id === expectedIdFor(fx.snapshot, c.expect))?.score ?? 0)
console.log(`best score on "None" cases: ${noneTop.map((x) => x.toFixed(2)).join(' ')}`)
console.log(`target scores, lowest five: ${[...hitScores].sort((a, b) => a - b).slice(0, 5).map((x) => x.toFixed(2)).join(' ')}`)
