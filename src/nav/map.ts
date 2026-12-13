// The navigation map: every place and action reachable now, as a tree of menus whose leaves are
// actions Orca's plugin API can perform. Pure: it is built from a Snapshot (live reads) and a
// Catalog (generated from Orca's typings), so it can be tested and evaluated without Orca.
import type { Catalog } from './catalog.ts'
import { buildBudgetMap } from './map-budget.ts'
import { buildFlatMap } from './map-flat.ts'
import { leafNodes } from './map-leaves.ts'
import { GENERATOR_VERSION, MAP_SCHEMA, MAX_OPTIONS, type MenuStyle, type BuildOptions, type NavMap, type NavNode, type NavPrompt, type Snapshot } from './map-types.ts'

export * from './map-types.ts'
export { APP_VIEW_IDS, COMMAND_LABELS, PAGE_ALIASES, VIEW_COMMANDS, bestWorkspace, slug, spokenName } from './map-names.ts'
export { OWN_PLUGIN } from './voice-controls.ts'

export function buildMap(snap: Snapshot, catalog: Catalog, opts: BuildOptions = {}): NavMap {
  if ((opts.strategy ?? 'budget') === 'budget') return buildBudgetMap(snap, catalog, opts)
  if (opts.strategy === 'flat') return buildFlatMap(snap, catalog, opts)
  const cap = Math.min(opts.maxOptions ?? MAX_OPTIONS, MAX_OPTIONS)
  const { nodes, add, commandIds, wsIds, projectName, here } = leafNodes(snap, catalog)
  const byProject = new Map<string, string[]>()
  for (const w of snap.workspaces) {
    const key = w.projectId ?? (w.kind === 'folder' ? 'folders' : 'other')
    byProject.set(key, [...(byProject.get(key) ?? []), `ws:${w.id}`])
  }
  const projectMenus: string[] = []
  for (const [pid, children] of byProject) {
    const name = projectName.get(pid) ?? (pid === 'folders' ? 'Folders' : 'Other workspaces')
    projectMenus.push(
      add({ id: `proj:${pid}`, kind: 'menu', label: `${name} workspaces`, hint: `project ${name}: ${children.length} workspaces`, children, source: 'live' })
    )
  }
  // One level if everything fits, else one sub-menu per project.
  const allWs = add({
    id: 'menu:workspaces',
    kind: 'menu',
    label: 'All workspaces',
    hint: 'every workspace and project in the sidebar',
    children: wsIds.length <= cap - 2 ? wsIds : projectMenus,
    source: 'live'
  })

  const { hereChildren, chatIds, focusedId } = here
  const root: string[] = []
  if (snap.focused) {
    root.push(
      add({ id: 'menu:here', kind: 'menu', label: `This workspace (${snap.focused.displayName})`, hint: 'tabs, terminals and chats of the workspace on screen', children: hereChildren, source: 'live' })
    )
  }
  if (chatIds.length) root.push(add({ id: 'menu:chats', kind: 'menu', label: 'Chats', hint: 'chat tabs in every workspace', children: chatIds, source: 'live' }))
  root.push(allWs)

  // Recently active workspaces repeat at the top, so the common case is one step.
  const recent = [...snap.workspaces]
    .filter((w) => w.lastActivityAt && !w.elsewhere)
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
    .slice(0, opts.recent ?? 8)
    .map((w) => `ws:${w.id}`)
  root.push(...recent, ...commandIds)

  add({ id: 'root', kind: 'menu', label: 'Orca', children: root, source: 'static' })

  const map: NavMap = {
    schema: MAP_SCHEMA,
    generator: GENERATOR_VERSION,
    orcaVersion: snap.orcaVersion,
    hostApi: catalog.hostApi,
    catalogHash: catalog.hash,
    builtAt: opts.now ?? Date.now(),
    dirty: false,
    rootId: 'root',
    nodes
  }
  enforceCap(map, cap)
  return map
}



/**
 * Per request: the agent in the focused chat is waiting on an approval or a question. Its options
 * become a menu at the root ("Answer the agent"), a per-turn root option (decide.ts optionsFor places
 * it after the stable options), and the retrieval shortcuts shrink to the slots left, so the budget still holds.
 */
export function withAnswer(map: NavMap, chat: string, orcaSessionId: string, prompt: NavPrompt): NavMap {
  const nodes: Record<string, NavNode> = { ...map.nodes }
  const children = prompt.options.slice(0, 50).map((o) => {
    const id = `ans:${prompt.promptId}:${o.id}`
    nodes[id] = { id, kind: 'action', label: o.label, hint: `answer to ${prompt.kind}: ${prompt.title}`, action: { type: 'agent.respond', orcaSessionId, promptId: prompt.promptId, optionId: o.id }, source: 'live' }
    return id
  })
  if (!children.length) return map
  if (map.style === 'flat') {
    // No group in a flat list: the answers are the root's per-turn options (blocks.ts tailRank keeps them as controls).
    const root = map.nodes[map.rootId]
    return { ...map, nodes: { ...nodes, [map.rootId]: { ...root, children: [...children, ...(root.children ?? []).filter((c) => !children.includes(c))] } } }
  }
  const verb = prompt.kind === 'approval' ? 'Approve or deny' : 'Answer'
  const label = `${verb}: ${prompt.title}`
  nodes['menu:answer'] = { id: 'menu:answer', kind: 'menu', label: label.length <= 90 ? label : `${label.slice(0, 89)}…`, hint: `the agent in ${chat || 'this chat'} is waiting`, children, source: 'live' }
  const root = map.nodes[map.rootId]
  nodes[map.rootId] = { ...root, children: ['menu:answer', ...(root.children ?? []).filter((c) => c !== 'menu:answer')] }
  return { ...map, nodes }
}

/** Splits any menu with more than cap-2 children (two slots stay for controls) into parts. */
export function enforceCap(map: NavMap, cap: number): void {
  const room = cap - 2
  for (const node of Object.values(map.nodes)) {
    if (node.kind !== 'menu' || !node.children || node.children.length <= room) continue
    const kids = node.children
    const parts = Math.ceil(kids.length / room)
    const per = Math.ceil(kids.length / Math.min(parts, room))
    const groups: string[] = []
    for (let i = 0; i < kids.length; i += per) {
      const slice = kids.slice(i, i + per)
      const first = map.nodes[slice[0]]?.label ?? ''
      const last = map.nodes[slice[slice.length - 1]]?.label ?? ''
      // Stable id: the parent's plus the first child's id, not the page number.
      const id = `part:${node.id}:${slice[0]}`
      map.nodes[id] = { id, kind: 'menu', label: `${node.label}: ${first} to ${last}`, hint: `part of ${node.label}`, children: slice, source: node.source }
      groups.push(id)
    }
    node.children = groups
    if (groups.length > room) enforceCap(map, cap)
  }
}

/** Every action reachable from a menu, once each. A flat map has no groups: from its root, every action is a leaf. */
export function leaves(map: NavMap, from = map.rootId): string[] {
  if (map.style === 'flat' && from === map.rootId) return Object.keys(map.nodes).filter((id) => map.nodes[id].kind === 'action')
  const seen = new Set<string>()
  const out: string[] = []
  const walk = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    const n = map.nodes[id]
    if (!n) return
    if (n.kind === 'action') out.push(id)
    else for (const c of n.children ?? []) walk(c)
  }
  walk(from)
  return out
}

/** Why a stored map can't be used as is, or null when it can. */
export function staleness(map: NavMap | null, current: { orcaVersion: string; catalogHash: string; style?: MenuStyle }): string | null {
  if (!map) return 'no map yet'
  if (map.schema !== MAP_SCHEMA || map.generator !== GENERATOR_VERSION) return 'map generator changed'
  if ((map.style ?? 'nested') !== (current.style ?? 'nested')) return 'menu style changed'
  if (map.orcaVersion !== current.orcaVersion) return `Orca changed from ${map.orcaVersion} to ${current.orcaVersion}`
  if (map.catalogHash !== current.catalogHash) return 'Orca plugin API changed'
  if (map.dirty) return map.dirtyReason ?? 'marked dirty'
  return null
}

