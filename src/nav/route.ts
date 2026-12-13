// Two-stage routing (menu style route, an evaluation variant): a cheap first stage picks the category of
// place the request is about (projects, workspaces, chats, tabs, Settings pages, views and panels, actions),
// then one flat decision over that category's list, plus the views and the recent block. "General" (the
// first stage unsure) offers the flat list of everything outside the large categories (projects and
// workspaces), which live only behind their category. The first stage is the lexical retriever (retrieve.ts):
// no model call, a few ms.
import { tailRank } from './blocks.ts'
import { type NavMap, type NavNode } from './map.ts'
import type { Retriever } from './retrieve.ts'

export type Category = 'projects' | 'workspaces' | 'chats' | 'tabs' | 'settings' | 'views' | 'actions'
export const CATEGORIES: Category[] = ['projects', 'workspaces', 'chats', 'tabs', 'settings', 'views', 'actions']
/** Categories that hold many places: they are offered only when the first stage picks them. */
export const LARGE: ReadonlySet<Category> = new Set<Category>(['projects', 'workspaces'])

/** What a leaf is, for the first stage: by its id and its action. */
export function categoryOf(n: NavNode): Category {
  if (n.id.startsWith('proj:')) return 'projects'
  if (n.id.startsWith('ws:')) return 'workspaces'
  const t = n.action?.type
  if (t === 'chat.open') return 'chats'
  if (t === 'tabs.activate' || t === 'terminal.focus' || n.id.startsWith('tab:') || n.id.startsWith('terminal:')) return 'tabs'
  if (t === 'settings.open' || n.id.startsWith('settings:')) return 'settings'
  if (n.id.startsWith('cmd:')) return 'views'
  return 'actions'
}

export type Routed = { map: NavMap; category: Category | 'general'; ms: number }

/**
 * The routed map for one utterance: the base flat map's views, recent block and per-turn controls, then the
 * chosen category's leaves in retrieval order, filled to the max. `minScore` and `margin` make the first stage
 * unsure (general) when the best category's match is weak or barely beats the next.
 */
export function routeMap(base: NavMap, utterance: string, r: Retriever, minScore = 1.25, margin = 0.5): Routed {
  const t0 = performance.now()
  const max = base.budget?.maxOptions ?? 52
  const ranked = r.rank(utterance, 1_000_000)
  const best = new Map<Category, number>()
  for (const x of ranked) {
    const n = base.nodes[x.id]
    if (!n || n.kind !== 'action') continue
    const c = categoryOf(n)
    if (!best.has(c)) best.set(c, x.score)
  }
  const order = [...best.entries()].sort((a, b) => b[1] - a[1])
  let category: Category | 'general' = 'general'
  if (order.length && order[0][1] >= minScore && (order.length < 2 || order[0][1] - order[1][1] >= margin)) category = order[0][0]

  const stable = new Set(base.stable ?? [])
  const recent = new Set(base.recent ?? [])
  const baseKids = base.nodes[base.rootId].children ?? []
  const keep = baseKids.filter((id) => stable.has(id) || recent.has(id) || tailRank(id) > 0 || id.startsWith('ans:'))
  const taken = new Set(keep)
  const candidates: string[] = []
  for (const x of ranked) {
    const n = base.nodes[x.id]
    if (!n || n.kind !== 'action' || taken.has(x.id)) continue
    const c = categoryOf(n)
    const inside = category === 'general' ? !LARGE.has(c) : c === category
    if (inside) candidates.push(x.id)
  }
  const free = Math.max(0, max - 1 - keep.length)
  const root = { ...base.nodes[base.rootId], children: [...keep, ...candidates.slice(0, free)] }
  return { map: { ...base, nodes: { ...base.nodes, [base.rootId]: root } }, category, ms: performance.now() - t0 }
}
