// The navigation map: every place and action reachable now, as a tree of menus whose leaves are
// actions Orca's plugin API can perform. Pure: it is built from a Snapshot (live reads) and a
// Catalog (generated from Orca's typings), so it can be tested and evaluated without Orca.
import type { Catalog } from './catalog.ts'
import { MORE_COMMAND_LABELS } from './commands-more.ts'
import { TEST4_COMMAND_LABELS } from './commands-test4.ts'
import { BOT_HINT, isBotWorkspace } from './bots.ts'
import { emit, normalize, type Group } from './budget.ts'
import { leafWeights, type UsageStats } from './usage.ts'

export const MAP_SCHEMA = 1
/** The recent block's cap (blocks in map.ts): at most this many workspaces and projects at the root. */
export const RECENT_MAX = 8
/** Bump when buildMap's output changes for the same inputs: stored maps then count as dirty. */
export const GENERATOR_VERSION = 12
/** Hard cap on options per question, controls included (Jev's reserved option tokens). */
export const MAX_OPTIONS = 256
/** The decision server labels options A-Z, a-z: 52 per question, controls included. */
export const DEFAULT_OPTIONS = 52

export type NavAction =
  | { type: 'commands.run'; action: string }
  | { type: 'workspace.open'; workspaceId: string; environment?: string; server?: string; elsewhere?: boolean }
  | { type: 'terminal.focus'; terminalId: string; workspaceId?: string }
  // Host API 1.11: opens a chat by its agent session (tab or sidebar). Before 1.11 it opens the workspace, and says so.
  | { type: 'chat.open'; workspaceId: string | null; sessionId: string; elsewhere?: boolean; server?: string }
  | { type: 'tabs.activate'; tabId: string; workspaceId?: string }
  | { type: 'project.open'; projectId: string }
  | { type: 'settings.open'; page: string }
  /** A palette command: `command` is an Orca action id, or `plugin:<key>/<id>` for a callable plugin command. */
  | { type: 'commands.execute'; command: string }
  /** The approval or question the agent in a chat is waiting on (live, per request). */
  | { type: 'agent.respond'; orcaSessionId: string; promptId: string; optionId: string }
  /** Starts a new agent session in a workspace ("New chat in <project>"). */
  | { type: 'agent.launch'; workspaceId: string; agent: string }
  /** Reverses the newest journaled change (undo.ts). Offered only at the root, per request. */
  | { type: 'undo' }
  /** A host method by name (host-actions.ts, voice-panel.ts): collapse, hide or remove a project, the theme, a panel. `done` is said after. */
  | { type: 'host.call'; method: string; params: Record<string, string | boolean>; done: string }

export type NavNode = {
  /** Stable across rebuilds: derived from Orca's own ids, never from position. */
  id: string
  kind: 'menu' | 'action'
  /** What the person would call it ("Voice nav plugin spike"). */
  label: string
  /** Extra words the decision model may match on: project, branch, status, synonyms. */
  hint?: string
  /** Menus only: child node ids, in display order. */
  children?: string[]
  action?: NavAction
  /** 'live' nodes come from current app state; 'static' from the catalog. */
  source: 'static' | 'live'
  /**
   * The project a workspace or project leaf belongs to (Orca's project id). A pick split between a
   * project and its own workspaces is sure of the place (turn.ts confidence).
   */
  project?: string
}

export type NavMap = {
  schema: number
  generator: number
  /** What the map was built against; a change in any of these marks it dirty. */
  orcaVersion: string
  hostApi: string
  catalogHash: string
  builtAt: number
  /** Set when Orca's version changes or a live event says the names are stale. */
  dirty: boolean
  dirtyReason?: string
  rootId: string
  nodes: Record<string, NavNode>
  /** Options per question, and how many of the root's are left free for per-utterance shortcuts. */
  budget?: { maxOptions: number; retrievalSlots: number }
  /**
   * The root's children that do not change from turn to turn (views, groups, pins), in display order.
   * Anything else the root holds is per turn (shortcuts, a pending answer, Undo, Go back) and is
   * offered after them (decide.ts optionsFor), so the decision server's prompt cache covers the rest.
   */
  stable?: string[]
  /**
   * The recent block (blocks.ts): the most recently used workspaces and projects that the root's spare
   * slots hold after its pins, sorted by name. Also the root's children, after `stable`.
   */
  recent?: string[]
  /** The usage weight of each root child (a group's is the sum of its leaves'): the order in which the budget gives up slots. */
  weights?: Record<string, number>
}

export type SnapWorkspace = {
  id: string
  name: string
  kind: 'worktree' | 'folder'
  project?: string | null
  projectId?: string | null
  path: string
  branch: string | null
  state?: string
  lastActivityAt?: number | null
  /** Paired Orca server the workspace lives on (CLI environment id and name), when known. */
  environment?: string
  server?: string
  /** On a paired server other than the one on screen: a plugin can't take the desktop there. */
  elsewhere?: boolean
}
export type SnapTab = { tabId: string; kind: string; label: string; workspaceId: string; active: boolean; agentSessionId: string | null }
export type SnapChat = { workspaceId: string | null; sessionId: string; label: string }
export type SnapCommand = { id: string; title: string; source: 'orca' | 'plugin'; pluginKey: string | null; callable: boolean }
export type SnapPage = { id: string; title: string; group: string | null }

export type Snapshot = {
  orcaVersion: string
  /** Read through host API 1.11 (tabs, commands, settings pages, paired servers' projects). */
  modern?: boolean
  projects: { id: string; name: string; hidden?: boolean }[]
  workspaces: SnapWorkspace[]
  focused: { workspaceId?: string; displayName: string; terminals: { id: string; title?: string }[] } | null
  /** Chats: the agent sessions of recent workspaces' chat tabs (host API 1.11), or Orca's profile tabs before it. */
  chats: SnapChat[]
  /** Host API 1.11: the focused workspace's tabs, in tab-bar order. */
  tabs?: SnapTab[]
  /** Host API 1.11: Settings pages. */
  pages?: SnapPage[]
  /** Host API 1.11: Orca's palette commands and the callable plugin commands. */
  commands?: SnapCommand[]
}

export type NavPrompt = { promptId: string; kind: 'approval' | 'question'; title: string; options: { id: string; label: string }[]; allowsText: boolean }

export type BuildOptions = {
  /** Options per menu, controls included (at most 256; default 52). */
  maxOptions?: number
  /** 'budget' (default): budgeted collapse by usage. 'legacy': the spike's fixed shape. */
  strategy?: 'budget' | 'legacy'
  /** Root options kept free for the per-utterance retrieved shortcuts (budget only). */
  retrievalSlots?: number
  /** Frequent leaves repeated at the root when their group is collapsed (budget only). */
  pins?: number
  /** Recorded use, for the weights (budget only). */
  usage?: UsageStats | null
  /** How many recently active workspaces to repeat at the top level (legacy only). */
  recent?: number
  now?: number
}

/** Retrieval shortcut slots for a budget, when not set: a third of it, at most 16. */
export const defaultRetrievalSlots = (maxOptions: number): number => Math.min(16, Math.floor(maxOptions / 3))

/** Ids reserved for the controls every menu gets at decision time. */
export const CONTROL_NONE = 'ctl:none'
/** This plugin's own id: its commands are never offered (Orca refuses a plugin running its own command). */
export const OWN_PLUGIN = 'local.voice-nav'
export const CONTROL_BACK = 'ctl:back'

/**
 * A name as it is said: "voice-chat" -> "voice chat", "snomed/snowstorm-lite" -> "snomed snowstorm lite".
 * Speech-to-text writes the spoken words, so a hint with them lets the decision model match "the Voice Chat project".
 */
export function spokenName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_/.]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** ` ("voice chat")` when the spoken form differs from the written name, else nothing. */
const saidAs = (name: string): string => (spokenName(name) !== name.toLowerCase() ? ` ("${spokenName(name)}")` : '')

/** Palette commands whose derived label is not what people call them: the views, by the names the app rail shows. */
export const COMMAND_LABELS: Record<string, { label: string; hint: string }> = {
  // "Open Settings" means this: the Settings window, not one of its pages.
  'app.settings': { label: 'Settings', hint: "Orca's settings, app settings, preferences: the Settings window" },
  'view.workspaces': { label: 'Workspaces', hint: 'the workspaces view: workspace list, workspaces menu, projects view, project list, all projects, the sidebar of workspaces, home' },
  'view.activity': { label: 'Activity', hint: 'the activity view: activity inbox, what the agents are doing, agent activity' },
  'view.tasks': { label: 'Tasks', hint: 'the tasks view: task list, issues, to do, todos, GitHub and Linear tasks' },
  'view.automations': { label: 'Automations', hint: 'the automations view: scheduled jobs, recurring runs' },
  'view.artifacts': { label: 'Artifacts', hint: 'the artifacts view: published pages, documents' },
  'view.skills': { label: 'Skills', hint: 'the skills view: agent skills' },
  'view.plugins': { label: 'Plugins', hint: 'the plugins view: extensions, marketplace, installed plugins' },
  'view.mobile': { label: 'Mobile', hint: 'the mobile view: phone, mobile app, paired phones' },
  'view.space': { label: 'Space', hint: 'the space view: disk space, storage, resource usage' },
  'workspace.openBoard': { label: 'Workspace board', hint: 'board, kanban, workspace board, overview of workspaces' },
  'sidebar.left.toggle': { label: 'Toggle workspaces sidebar', hint: 'left sidebar, workspace list sidebar, hide or show the sidebar' },
  ...MORE_COMMAND_LABELS,
  ...TEST4_COMMAND_LABELS
}

/** The app's main views and the Settings window: root options in every map. */
export const APP_VIEW_IDS: ReadonlySet<string> = new Set(['cmd:app.settings', ...['workspaces', 'activity', 'tasks', 'automations', 'artifacts', 'skills', 'plugins', 'mobile', 'space'].map((v) => `cmd:view.${v}`)])

/** The view a palette command opens, as ui.readState names it (history: a view is a place). */
export const VIEW_COMMANDS: Record<string, string> = {
  tasks: 'view.tasks',
  plugins: 'view.plugins',
  activity: 'view.activity',
  automations: 'view.automations',
  artifacts: 'view.artifacts',
  skills: 'view.skills',
  mobile: 'view.mobile',
  space: 'view.space'
}

/** Words people use for each Settings page, beyond its title. */
export const PAGE_ALIASES: Record<string, string> = {
  agents: 'coding agents, Claude, Codex, agent defaults',
  'mcp-servers': 'MCP, tool servers',
  accounts: 'API keys, AI providers, model accounts, logins',
  orchestration: 'workers, coordinators, multi-agent',
  'computer-use': 'screen control, controlling the computer',
  voice: 'dictation, speech, microphone',
  'orca-account': 'sign in, log in, my account',
  'setup-guide': 'onboarding, getting started, setup checklist',
  general: 'general preferences, language, startup',
  'workspace-cleanup': 'cleanup, old workspaces, disk space',
  integrations: 'GitHub, Linear, Jira, connections',
  mobile: 'phone, mobile app, pairing a phone',
  bots: 'Slack, Telegram, chat bots',
  automations: 'scheduled jobs, recurring runs',
  artifacts: 'published pages',
  'share-skills': 'sharing skills',
  'shared-links': 'links I shared',
  'session-history': 'session search, chat history, past agent sessions',
  git: 'git, source control, commits, branches',
  tasks: 'task sources, issue trackers',
  terminal: 'shell, terminal font, scrollback',
  'quick-commands': 'snippets, saved commands',
  browser: 'built-in browser, web view',
  'mobile-emulator': 'device emulator, phone preview',
  appearance: 'theme, colors, dark mode, light mode, fonts, how Orca looks',
  chat: 'chat UI, chat user interface, chat appearance, chat display, how chats look, chat layout',
  input: 'input and editing, editor, typing, keyboard input',
  notifications: 'alerts, sounds, badges',
  shortcuts: 'keyboard shortcuts, key bindings, hotkeys',
  stats: 'usage, statistics, costs, tokens',
  ssh: 'SSH, remote machines',
  servers: 'paired servers, remote Orca',
  privacy: 'telemetry, data collection',
  advanced: 'advanced options',
  dev: 'developer tools, dev tools',
  experimental: 'experimental features, labs',
  plugins: 'extensions, plugin settings',
  'project-settings': "this project's settings, repository settings"
}

/** A project's workspace to go to: one with a chat (an agent session), else the most recently active. */
export function bestWorkspace(own: SnapWorkspace[], withChat: Set<string | null>): SnapWorkspace {
  const recent = (a: SnapWorkspace, b: SnapWorkspace) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)
  const chatted = own.filter((w) => withChat.has(w.id)).sort(recent)
  return chatted[0] ?? [...own].sort(recent)[0]
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x'
}

/** The leaves: every action, from the catalog and live state, plus what the focused workspace holds. */
function leafNodes(snap: Snapshot, catalog: Catalog) {
  const nodes: Record<string, NavNode> = {}
  const add = (n: NavNode): string => {
    nodes[n.id] = n
    return n.id
  }

  // --- static: Orca's palette commands. Host API 1.11 lists them (and the callable plugin commands); before it, the catalog's built-in actions.
  const known = new Map(catalog.actions.map((a) => [a.action, a]))
  const commandIds: string[] = []
  if (snap.commands) {
    for (const c of snap.commands) {
      if (c.source === 'plugin' && (!c.callable || c.pluginKey === OWN_PLUGIN)) continue
      const builtin = c.source === 'orca' ? known.get(c.id) : undefined
      const action: NavAction = builtin ? { type: 'commands.run', action: c.id } : { type: 'commands.execute', command: c.id }
      const own = c.source === 'orca' ? COMMAND_LABELS[c.id] : undefined
      commandIds.push(
        add({
          id: `cmd:${c.id}`,
          kind: 'action',
          label: own?.label ?? builtin?.label ?? c.title,
          hint: own?.hint || builtin?.hint || (c.source === 'plugin' ? `plugin ${c.pluginKey ?? ''}`.trim() : undefined),
          action,
          source: 'static'
        })
      )
    }
  } else {
    for (const a of catalog.actions) {
      const own = COMMAND_LABELS[a.action]
      commandIds.push(add({ id: `cmd:${a.action}`, kind: 'action', label: own?.label ?? a.label, hint: own?.hint || a.hint || undefined, action: { type: 'commands.run', action: a.action }, source: 'static' }))
    }
  }

  // --- static: Settings pages (host API 1.11)
  const settingIds = (snap.pages ?? []).map((p) =>
    add({
      id: `settings:${p.id}`,
      kind: 'action',
      label: `${p.title} settings`,
      hint: [`settings page${p.group ? `, ${p.group}` : ''}`, PAGE_ALIASES[p.id] ?? (p.id.startsWith('plugin:') ? `the ${p.title} plugin's settings` : '')].filter(Boolean).join(': '),
      action: { type: 'settings.open', page: p.id },
      source: 'static'
    })
  )

  // --- live: workspaces, grouped by project
  const projectName = new Map(snap.projects.map((p) => [p.id, p.name]))
  const wsNode = (w: SnapWorkspace): string => {
    const proj = w.project ?? (w.projectId ? projectName.get(w.projectId) : undefined)
    const bits = [
      isBotWorkspace(w) ? BOT_HINT : '',
      proj ? `project ${proj}${saidAs(proj)}` : w.kind === 'folder' ? 'folder' : '',
      w.branch ? `branch ${w.branch}` : '',
      w.state && w.state !== 'inactive' ? w.state : '',
      w.server ? `on server ${w.server}${w.elsewhere ? ' (not the one on screen)' : ''}` : ''
    ].filter(Boolean)
    // "main" or a branch name says little out loud: lead with the project then.
    const generic = !w.name || /^(main|master|develop|trunk)$/i.test(w.name) || w.name === w.branch
    const label = generic && proj ? `${proj} (${w.name || w.branch})` : w.name
    return add({ id: `ws:${w.id}`, kind: 'action', label, hint: bits.join(', ') || undefined, action: { type: 'workspace.open', workspaceId: w.id, ...(w.environment ? { environment: w.environment, server: w.server, elsewhere: !!w.elsewhere } : {}) }, source: 'live', ...(w.projectId ? { project: w.projectId } : {}) })
  }
  const wsIds = snap.workspaces.map(wsNode)

  // --- live (host API 1.11): a project leaf opens the project's live workspace: the one with a chat, else the most
  // recently active. Never project.open, which can start a new terminal in the project. Only for projects with
  // two or more workspaces: with one, the workspace leaf is the same place. Every project with a workspace also
  // gets "New chat in <project>", for when a new one is asked for.
  const projectLeaf = new Map<string, string>()
  const newChatLeaf = new Map<string, string>()
  if (snap.modern) {
    const withChat = new Set(snap.chats.map((c) => c.workspaceId).filter(Boolean))
    for (const p of snap.projects) {
      const own = snap.workspaces.filter((w) => w.projectId === p.id)
      if (!own.length) continue
      const best = bestWorkspace(own, withChat)
      const open = nodes[`ws:${best.id}`]?.action
      if (own.length >= 2 && open) {
        // "Open the voice chat project" and "the voice chat workspace" (of a project with several) both mean this.
        const hint = `project ${p.name}${saidAs(p.name)}: opens its live workspace (of ${own.length})`
        projectLeaf.set(p.id, add({ id: `proj:${p.id}`, kind: 'action', label: `Project ${p.name}`, hint, action: open, source: 'live', project: p.id }))
      }
      const hint = `start a new agent chat (a new session) in project ${p.name}${saidAs(p.name)}, in ${best.name}; only when a new chat or session is asked for`
      newChatLeaf.set(p.id, add({ id: `new:${p.id}`, kind: 'action', label: `New chat in ${p.name}`, hint, action: { type: 'agent.launch', workspaceId: best.id, agent: 'claude' }, source: 'live' }))
    }
  }

  // --- live: the focused workspace's tabs (host API 1.11), or its terminals and chats before it
  const hereChildren: string[] = []
  const focusedId = snap.focused?.workspaceId
  const tabLeafBySession = new Map<string, string>()
  for (const t of snap.tabs ?? []) {
    const id = add({
      id: `tab:${t.tabId}`,
      kind: 'action',
      label: t.label || `${t.kind} tab`,
      hint: `${t.kind} tab in this workspace`,
      action: { type: 'tabs.activate', tabId: t.tabId, workspaceId: t.workspaceId },
      source: 'live'
    })
    hereChildren.push(id)
    if (t.kind === 'chat' && t.agentSessionId) tabLeafBySession.set(t.agentSessionId, id)
  }
  if (!snap.tabs) {
    for (const t of snap.focused?.terminals ?? []) {
      hereChildren.push(
        add({ id: `term:${t.id}`, kind: 'action', label: t.title || 'Terminal', hint: 'terminal tab in this workspace', action: { type: 'terminal.focus', terminalId: t.id, workspaceId: focusedId }, source: 'live' })
      )
    }
  }
  const chatIds: string[] = []
  for (const c of snap.chats) {
    // A chat tab of this workspace is its tab leaf: the same place, one option.
    const tab = tabLeafBySession.get(c.sessionId)
    if (tab) {
      chatIds.push(tab)
      continue
    }
    const ws = snap.workspaces.find((w) => w.id === c.workspaceId)
    const id = add({
      id: `chat:${c.sessionId}`,
      kind: 'action',
      // The chat's title rarely says where it is; people name the workspace ("the fix voice bugs chat").
      label: `${c.label || 'Chat'}${ws ? ` (chat in ${ws.name})` : ''}`,
      hint: `chat${ws ? ` in workspace ${ws.name}${ws.project ? ` (project ${ws.project})` : ''}${ws.server ? ` on server ${ws.server}` : ''}` : ''}`,
      action: { type: 'chat.open', workspaceId: c.workspaceId, sessionId: c.sessionId, ...(ws?.elsewhere ? { elsewhere: true, server: ws.server } : {}) },
      source: 'live'
    })
    chatIds.push(id)
    if (focusedId && c.workspaceId === focusedId && !snap.tabs) hereChildren.push(id)
  }
  return { nodes, add, commandIds, settingIds, wsIds, projectName, projectLeaf, newChatLeaf, here: { hereChildren, chatIds, focusedId } }
}

export function buildMap(snap: Snapshot, catalog: Catalog, opts: BuildOptions = {}): NavMap {
  if ((opts.strategy ?? 'budget') === 'budget') return buildBudgetMap(snap, catalog, opts)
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
 * The budgeted map (NAVMAP-BUDGET.md): the fully expanded tree of groups (this workspace, chats,
 * workspaces by org and project, built-in views), collapsed by usage until every menu fits
 * `maxOptions` with its controls. The root keeps `retrievalSlots` free for per-utterance
 * shortcuts, and repeats up to `pins` frequent leaves whose group got collapsed.
 */
function buildBudgetMap(snap: Snapshot, catalog: Catalog, opts: BuildOptions): NavMap {
  const maxOptions = Math.min(opts.maxOptions ?? DEFAULT_OPTIONS, MAX_OPTIONS)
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
    const g: Group = { id: `grp:${pid}`, label: `${name} workspaces`, hint: `project ${name}: ${wsIdsOf.length} workspaces`, items, source: 'live' }
    if (!items.length) continue
    byOrg.set(org, [...(byOrg.get(org) ?? []), g])
  }
  const wsItems: Group[] = []
  for (const [org, projects] of byOrg) {
    if (!org || projects.length < 2) wsItems.push(...projects)
    else wsItems.push({ id: `org:${slug(org)}`, label: `${org} projects`, hint: `${projects.length} projects under ${org}/`, items: projects, source: 'live' })
  }

  const top: Group[] = []
  if (snap.focused) top.push({ id: 'menu:here', label: `This workspace (${snap.focused.displayName})`, hint: 'tabs, terminals and chats of the workspace on screen', items: here.hereChildren, source: 'live' })
  top.push({ id: 'menu:chats', label: 'Chats', hint: 'chat tabs in every workspace', items: here.chatIds, source: 'live' })
  // "New chat in <project>": one menu under All workspaces; a root shortcut only when a new one is asked for (decide.ts).
  const fresh = [...newChatLeaf.values()]
  if (fresh.length) wsItems.push({ id: 'menu:newchats', label: 'New chats', hint: 'start a new chat (a new agent session) in a project', items: fresh, source: 'live' })
  top.push({ id: 'menu:workspaces', label: 'All workspaces', hint: 'every workspace and project in the sidebar', items: wsItems, source: 'live' })
  const settings: Group[] = settingIds.length ? [{ id: 'menu:settings', label: 'Settings pages', hint: 'Orca settings pages', items: settingIds, source: 'static' }] : []
  // The app's main views (the app rail: Workspaces, Activity, Tasks, ...) and Settings are always root options.
  // The views in the app rail's order (APP_VIEW_IDS), so the root's first options never move.
  const views = [...APP_VIEW_IDS].filter((id) => commandIds.includes(id))
  top.push({ id: 'menu:views', label: 'Views and panels', hint: 'Orca sidebars, panels, history and views', items: [...commandIds.filter((id) => !APP_VIEW_IDS.has(id)), ...settings], source: 'static' })

  // Room for children, after the controls: "None" everywhere, "Back" below the root, and the views.
  const rootRoom = maxOptions - 1 - retrievalSlots - views.length
  const pins = Math.max(0, Math.min(opts.pins ?? 8, Math.floor(rootRoom / 2)))
  const room = (depth: number): number => (depth === 0 ? rootRoom - pins : maxOptions - 2)
  const root = normalize({ id: 'root', label: 'Orca', items: top, source: 'static' }, room(1), ctx)
  const menus: NavNode[] = []
  // Groups in a fixed order: Views and panels (Settings, palette commands) first, then this workspace, chats, workspaces.
  // Usage picks what is shown and pinned; it does not reorder it, so the root's stable part is the same from turn to turn.
  const groups = emit(root, room, ctx, 0, menus).sort((a, b) => rootRank(a) - rootRank(b))
  const rootChildren = [...views, ...groups]
  for (const m of menus) nodes[m.id] = m

  // Pins: the heaviest leaves the root no longer shows, in the slots the collapse left (at most `pins`); shown by name, after the groups.
  const spare = Math.max(0, rootRoom + views.length - rootChildren.length)
  // The recent block takes at most RECENT_MAX, and at most a third of the spare slots; the pins take the rest.
  const recentRoom = Math.min(RECENT_MAX, Math.floor(spare / 3))
  const shown = new Set(rootChildren)
  const pinned = allLeaves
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
function recentLeaves(snap: Snapshot, projectLeaf: Map<string, string>, nodes: Record<string, NavNode>, taken: Set<string>, room: number): string[] {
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

/** Every action reachable from a menu, once each. */
export function leaves(map: NavMap, from = map.rootId): string[] {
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
export function staleness(map: NavMap | null, current: { orcaVersion: string; catalogHash: string }): string | null {
  if (!map) return 'no map yet'
  if (map.schema !== MAP_SCHEMA || map.generator !== GENERATOR_VERSION) return 'map generator changed'
  if (map.orcaVersion !== current.orcaVersion) return `Orca changed from ${map.orcaVersion} to ${current.orcaVersion}`
  if (map.catalogHash !== current.catalogHash) return 'Orca plugin API changed'
  if (map.dirty) return map.dirtyReason ?? 'marked dirty'
  return null
}

export { slug }
