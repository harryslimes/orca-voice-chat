// The budgeted map (NAVMAP-BUDGET.md), split out of map.ts. Pure.
import type { Catalog } from './catalog.ts'
import { emit, normalize, type Group } from './budget.ts'
import { leafWeights } from './usage.ts'
import { leafNodes } from './map-leaves.ts'
import { APP_VIEW_IDS, slug } from './map-names.ts'
import { DEFAULT_OPTIONS, GENERATOR_VERSION, MAP_SCHEMA, MAX_OPTIONS, RECENT_MAX, defaultRetrievalSlots, type BuildOptions, type NavMap, type NavNode, type Snapshot } from './map-types.ts'

/**
 * The budgeted map (NAVMAP-BUDGET.md): the fully expanded tree of groups (this workspace, chats,
 * workspaces by org and project, built-in views), collapsed by usage until every menu fits
 * `maxOptions` with its controls. The root keeps `retrievalSlots` free for per-utterance
 * shortcuts, and repeats up to `pins` frequent leaves whose group got collapsed.
 */
export function buildBudgetMap(snap: Snapshot, catalog: Catalog, opts: BuildOptions): NavMap {
  const maxOptions = Math.min(opts.maxOptions ?? DEFAULT_OPTIONS, MAX_OPTIONS)
  const explicit = !!opts.trial?.explicitLabels
  const retrievalSlots = Math.max(0, Math.min(opts.retrievalSlots ?? defaultRetrievalSlots(maxOptions), maxOptions - 8))
  const now = opts.now ?? Date.now()
  const { nodes, commandIds, settingIds, projectName, projectLeaf, newChatLeaf, here } = leafNodes(snap, catalog)
  const allLeaves = Object.keys(nodes)
  const weights = leafWeights(allLeaves, snap, opts.usage ?? null, now)
  const ctx = { weight: (id: string) => weights.get(id) ?? 0, label: (id: string) => nodes[id]?.label ?? id }

  // Workspaces by org ("snomed" of "snomed/snowstorm") and project.
  const byProject = new Map<string, string[]>()
  for (const w of snap.workspaces) {
    const key = w.projectId ?? (w.kind === 'folder' ? 'folders' : 'other')
    byProject.set(key, [...(byProject.get(key) ?? []), `ws:${w.id}`])
  }
  const byOrg = new Map<string, Group[]>()
  for (const [pid, wsIdsOf] of byProject) {
    const name = projectName.get(pid) ?? (pid === 'folders' ? 'Folders' : 'Other workspaces')
    const org = name.includes('/') ? name.slice(0, name.indexOf('/')) : ''
    const leaf = projectLeaf.get(pid)
    const items = leaf ? [leaf, ...wsIdsOf] : wsIdsOf
    const g: Group = explicit
      ? { id: `grp:${pid}`, label: `Project ${name}`, hint: `open the full list of its ${wsIdsOf.length} workspaces`, items, source: 'live' }
      : { id: `grp:${pid}`, label: `${name} workspaces`, hint: `project ${name}: ${wsIdsOf.length} workspaces`, items, source: 'live' }
    if (!items.length) continue
    byOrg.set(org, [...(byOrg.get(org) ?? []), g])
  }
  const wsItems: Group[] = []
  for (const [org, projects] of byOrg) {
    if (!org || projects.length < 2) wsItems.push(...projects)
    else wsItems.push(explicit ? { id: `org:${slug(org)}`, label: `Projects: ${org}`, hint: `open the full list of the ${org} projects`, items: projects, source: 'live' } : { id: `org:${slug(org)}`, label: `${org} projects`, hint: `${projects.length} projects under ${org}/`, items: projects, source: 'live' })
  }

  const top: Group[] = []
  if (snap.focused) top.push({ id: 'menu:here', label: `This workspace (${snap.focused.displayName})`, hint: 'tabs, terminals and chats of the workspace on screen', items: here.hereChildren, source: 'live' })
  top.push({ id: 'menu:chats', label: 'Chats', hint: explicit ? 'open the full list of chat tabs in every workspace' : 'chat tabs in every workspace', items: here.chatIds, source: 'live' })
  // "New chat in <project>": one menu under All workspaces; a root shortcut only when a new one is asked for (decide.ts).
  const fresh = [...newChatLeaf.values()]
  if (fresh.length) wsItems.push({ id: 'menu:newchats', label: 'New chats', hint: 'start a new chat (a new agent session) in a project', items: fresh, source: 'live' })
  top.push(explicit ? { id: 'menu:workspaces', label: 'Workspaces', hint: 'open the full list of all projects and workspaces on all servers', items: wsItems, source: 'live' } : { id: 'menu:workspaces', label: 'All workspaces', hint: 'every workspace and project in the sidebar', items: wsItems, source: 'live' })
  const settings: Group[] = settingIds.length ? [{ id: 'menu:settings', label: 'Settings pages', hint: 'Orca settings pages', items: settingIds, source: 'static' }] : []
  // The app's main views (the app rail: Workspaces, Activity, Tasks, ...) and Settings are always root options.
  // The views in the app rail's order (APP_VIEW_IDS), so the root's first options never move.
  const views = [...APP_VIEW_IDS].filter((id) => commandIds.includes(id))
  top.push({ id: 'menu:views', label: 'Views and panels', hint: explicit ? 'open the full list of Orca views, panels and settings' : 'Orca sidebars, panels, history and views', items: [...commandIds.filter((id) => !APP_VIEW_IDS.has(id)), ...settings], source: 'static' })

  // Room for children, after the controls: "None" everywhere, "Back" below the root, and the views.
  const rootRoom = maxOptions - 1 - retrievalSlots - views.length
  const pins = Math.max(0, Math.min(opts.pins ?? 8, Math.floor(rootRoom / 2)))
  const room = (depth: number): number => (depth === 0 ? rootRoom - pins : maxOptions - 2)
  const pure = !!opts.trial?.pureRoot
  const root = normalize({ id: 'root', label: 'Orca', items: top, source: 'static' }, room(1), ctx, pure)
  const menus: NavNode[] = []
  // Groups in a fixed order: Views and panels (Settings, palette commands) first, then this workspace, chats, workspaces.
  // Usage picks what is shown and pinned; it does not reorder it, so the root's stable part is the same from turn to turn.
  const groups = emit(root, room, ctx, 0, menus, pure).sort((a, b) => rootRank(a) - rootRank(b))
  const rootChildren = [...views, ...groups]
  for (const m of menus) nodes[m.id] = m

  // Pins: the heaviest leaves the root no longer shows, in the slots the collapse left (at most `pins`); shown by name, after the groups.
  const spare = Math.max(0, rootRoom + views.length - rootChildren.length)
  // The recent block takes at most RECENT_MAX, and at most a third of the spare slots; the pins take the rest.
  const recentRoom = Math.min(opts.recentMax ?? RECENT_MAX, Math.floor(spare / 3))
  const shown = new Set(rootChildren)
  const pinned = (pure ? [] : allLeaves)
    .filter((id) => nodes[id].kind === 'action' && !shown.has(id))
    .sort((a, b) => ctx.weight(b) - ctx.weight(a) || a.localeCompare(b))
    .slice(0, spare - recentRoom)
    .sort((a, b) => nodes[a].label.localeCompare(nodes[b].label, 'en', { sensitivity: 'base' }) || a.localeCompare(b))
  // Recent: the workspaces and projects used most recently fill the spare slots the pins left (sorted by name, not by recency).
  const stableIds = [...rootChildren, ...pinned]
  const taken = new Set(stableIds)
  const recent = recentLeaves(snap, projectLeaf, nodes, taken, recentRoom)
  const children = [...stableIds, ...recent]
  nodes.root = { id: 'root', kind: 'menu', label: 'Orca', children, source: 'static' }
  const rootWeights: Record<string, number> = {}
  for (const id of children) rootWeights[id] = subtreeWeight(nodes, id, ctx.weight)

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
    trial: opts.trial,
    stable: stableIds,
    recent,
    weights: rootWeights
  }
}

/** A node's usage weight: a leaf's, or the sum over the leaves under a menu. */
function subtreeWeight(nodes: Record<string, NavNode>, id: string, weight: (id: string) => number, seen = new Set<string>()): number {
  if (seen.has(id)) return 0
  seen.add(id)
  const n = nodes[id]
  if (!n || n.kind === 'action') return weight(id)
  return (n.children ?? []).reduce((sum, c) => sum + subtreeWeight(nodes, c, weight, seen), 0)
}

/**
 * The recent block: up to `room` leaves, the most recently active workspaces and projects not already
 * shown. A project's time is its newest workspace's; it stands for its live workspace (projectLeaf).
 * Returned sorted by name.
 */
export function recentLeaves(snap: Snapshot, projectLeaf: Map<string, string>, nodes: Record<string, NavNode>, taken: Set<string>, room: number): string[] {
  if (room <= 0) return []
  const cands: { id: string; at: number }[] = []
  const newest = new Map<string, number>()
  for (const w of snap.workspaces) {
    if (!w.lastActivityAt || w.elsewhere) continue
    const id = `ws:${w.id}`
    if (nodes[id]) cands.push({ id, at: w.lastActivityAt })
    if (w.projectId) newest.set(w.projectId, Math.max(newest.get(w.projectId) ?? 0, w.lastActivityAt))
  }
  for (const [pid, at] of newest) {
    const leaf = projectLeaf.get(pid)
    if (leaf) cands.push({ id: leaf, at })
  }
  const picked = cands
    .filter((c) => !taken.has(c.id))
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
    .slice(0, room)
    .map((c) => c.id)
  return picked.sort((a, b) => nodes[a].label.localeCompare(nodes[b].label, 'en', { sensitivity: 'base' }) || a.localeCompare(b))
}

const ROOT_GROUP_ORDER = ['menu:views', 'menu:here', 'menu:chats', 'menu:workspaces']
const rootRank = (id: string): number => {
  const i = ROOT_GROUP_ORDER.indexOf(id)
  return i < 0 ? ROOT_GROUP_ORDER.length : i
}
