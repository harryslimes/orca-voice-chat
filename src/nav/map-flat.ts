// The flat map (menu style flat): one decision question over one list of leaves, no group nodes.
// The root's stable part is the app's views (the app rail), as in the budgeted map; the recent block
// is the most recently used workspaces and projects; everything else is retrieved per utterance
// (decide.ts withShortcuts) into the free slots up to maxOptions. The retriever ranks every action
// (retrieve.ts), so nothing is lost to a group. Pure, like the other maps.
import type { Catalog } from './catalog.ts'
import { leafNodes } from './map-leaves.ts'
import { APP_VIEW_IDS } from './map-names.ts'
import { recentLeaves } from './map-budget.ts'
import { leafWeights } from './usage.ts'
import { DEFAULT_OPTIONS, FLAT_MAX_OPTIONS, GENERATOR_VERSION, MAP_SCHEMA, RECENT_MAX, type BuildOptions, type NavMap, type NavNode, type Snapshot } from './map-types.ts'

/** Smallest flat list worth making: the views, the recent block and None need room for something to retrieve. */
const FLAT_MIN_OPTIONS = 8

export function buildFlatMap(snap: Snapshot, catalog: Catalog, opts: BuildOptions): NavMap {
  const maxOptions = Math.max(FLAT_MIN_OPTIONS, Math.min(opts.maxOptions ?? DEFAULT_OPTIONS, FLAT_MAX_OPTIONS))
  const now = opts.now ?? Date.now()
  const { nodes, commandIds, projectLeaf } = leafNodes(snap, catalog)
  const allLeaves = Object.keys(nodes).filter((id) => nodes[id].kind === 'action')
  const weights = leafWeights(allLeaves, snap, opts.usage ?? null, now)

  // The views stay first, in the app rail's order. At most half the list, so retrieval always has room.
  const views = [...APP_VIEW_IDS].filter((id) => commandIds.includes(id)).slice(0, Math.floor((maxOptions - 1) / 2))
  // The recent block: up to RECENT_MAX, and at most a third of what the views leave.
  const recentRoom = Math.min(RECENT_MAX, Math.floor((maxOptions - 1 - views.length) / 3))
  const recent = recentLeaves(snap, projectLeaf, nodes, new Set(views), recentRoom)
  // The rest of the list is retrieved per utterance (decide.ts withShortcuts): these are its free slots.
  const retrievalSlots = Math.max(0, maxOptions - 1 - views.length - recent.length)
  const children = [...views, ...recent]

  const root: NavNode = { id: 'root', kind: 'menu', label: 'Orca', children, source: 'static' }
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
    nodes: { ...nodes, root },
    budget: { maxOptions, retrievalSlots },
    style: 'flat',
    trial: opts.trial,
    stable: views,
    recent,
    weights: rootWeights
  }
}
