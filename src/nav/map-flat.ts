// The flat map (a decision server that takes one long list, such as GLiDE-2B): the root is a single menu of
// the most used places, sized to the server's options. The rest stay in the map, reached by the retrieved
// shortcuts (retrievalSlots) or by name. Pure, like map-budget.ts.
import { leafWeights } from './usage.ts'
import { leafNodes } from './map-leaves.ts'
import { DEFAULT_OPTIONS, GENERATOR_VERSION, MAP_SCHEMA, MAX_OPTIONS, defaultRetrievalSlots, type BuildOptions, type NavMap, type Snapshot } from './map-types.ts'
import type { Catalog } from './catalog.ts'

export function buildFlatMap(snap: Snapshot, catalog: Catalog, opts: BuildOptions): NavMap {
  const maxOptions = Math.min(opts.maxOptions ?? DEFAULT_OPTIONS, MAX_OPTIONS)
  const retrievalSlots = Math.max(0, Math.min(opts.retrievalSlots ?? defaultRetrievalSlots(maxOptions), maxOptions - 8))
  const now = opts.now ?? Date.now()
  const { nodes } = leafNodes(snap, catalog)
  const leaves = Object.keys(nodes).filter((id) => nodes[id].kind === 'action')
  const weights = leafWeights(leaves, snap, opts.usage ?? null, now)
  // The most used first; ties by label, so the order is stable from turn to turn.
  const ranked = [...leaves].sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0) || nodes[a].label.localeCompare(nodes[b].label, 'en', { sensitivity: 'base' }) || a.localeCompare(b))
  // One room is left for "None", the rest for shortcuts.
  const children = ranked.slice(0, Math.max(1, maxOptions - 1 - retrievalSlots))
  nodes.root = { id: 'root', kind: 'menu', label: 'Orca', children, source: 'static' }
  const rootWeights: Record<string, number> = {}
  for (const id of children) rootWeights[id] = weights.get(id) ?? 0
  return {
    schema: MAP_SCHEMA,
    generator: GENERATOR_VERSION,
    orcaVersion: snap.orcaVersion,
    hostApi: catalog.hostApi,
    catalogHash: catalog.hash,
    builtAt: now,
    dirty: false,
    rootId: 'root',
    nodes,
    budget: { maxOptions, retrievalSlots },
    stable: children,
    recent: [],
    weights: rootWeights
  }
}
