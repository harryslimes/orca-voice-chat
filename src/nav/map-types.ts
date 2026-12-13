// The navigation map's types and constants (split out of map.ts, which re-exports them).
import type { UsageStats } from './usage.ts'
import type { VoiceControl } from './voice-controls.ts'

export const MAP_SCHEMA = 1
/** The recent block's cap (blocks in map.ts): at most this many workspaces and projects at the root. */
export const RECENT_MAX = 8
/** Bump when buildMap's output changes for the same inputs: stored maps then count as dirty. */
export const GENERATOR_VERSION = 15
/** Hard cap on options per question, controls included (Jev's reserved option tokens). */
export const MAX_OPTIONS = 256
/** The decision server labels options A-Z, a-z: 52 per question, controls included. */
export const DEFAULT_OPTIONS = 52
/** The flat menu's cap (menu style flat): GLiDE-2B reads 255 options, labelled (A)..(Z), (AA).. (map-flat.ts). */
export const FLAT_MAX_OPTIONS = 255
/** How the menus are built: 'nested' (budgeted groups, the default) or 'flat' (one list of leaves, no groups: map-flat.ts). */
export type MenuStyle = 'nested' | 'flat'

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
  /** One of the Voice panel's controls (voice-controls.ts), run in-process: pin, voice on or off, patience, mute. */
  | { type: 'voice.control'; control: VoiceControl }
  /** The approval or question the agent in a chat is waiting on (live, per request). */
  | { type: 'agent.respond'; orcaSessionId: string; promptId: string; optionId: string }
  /** A new worktree workspace in a Git project, with an agent chat started in it, then shown (new-workspace.ts). */
  | { type: 'workspace.create'; projectId: string; project: string; name: string; agent: string }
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
  /** The menu style the map was built in. Absent on a nested map. A flat map has no group nodes: every leaf is an action, and `leaves` reads them all from the root. */
  style?: MenuStyle
  /** The evaluation knobs the map was built with (Trial); absent in the app. */
  trial?: Trial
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
/** `at`: when the chat was last active (the CLI's updatedAt), when known. */
export type SnapChat = { workspaceId: string | null; sessionId: string; label: string; at?: number }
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

/** Evaluation knobs (eval/matrix-groups.sh), not app settings: how the menus are worded and filled. Unset in the app. */
export type Trial = {
  /** Budgeted menus: plain group names with explicit hints ("Projects: open the full list of all projects"). */
  explicitLabels?: boolean
  /** The "None" option says it is not inside any group either. */
  explicitNone?: boolean
  /** A flat list fills to its max with every leaf, weak matches included, instead of only the leaves that match some letters. */
  fill?: boolean
  /** Budgeted menus: the root holds its views and its groups only (every group collapsed, single-item groups kept). */
  pureRoot?: boolean
}

export type BuildOptions = {
  /** Options per menu, controls included (at most 256; default 52). */
  maxOptions?: number
  /** 'budget' (default, menu style nested): budgeted collapse by usage. 'flat': one list of leaves, no groups (map-flat.ts). 'legacy': the spike's fixed shape. */
  strategy?: 'budget' | 'flat' | 'legacy'
  /** Root options kept free for the per-utterance retrieved shortcuts (budget only). */
  retrievalSlots?: number
  /** Frequent leaves repeated at the root when their group is collapsed (budget only). */
  pins?: number
  /** Recorded use, for the weights (budget only). */
  usage?: UsageStats | null
  /** The most recently used workspaces and projects shown at the root (budget only; default RECENT_MAX). */
  recentMax?: number
  /** Evaluation knobs (Trial). */
  trial?: Trial
  /** How many recently active workspaces to repeat at the top level (legacy only). */
  recent?: number
  now?: number
}

/** Retrieval shortcut slots for a budget, when not set: a third of it, at most 16. */
export const defaultRetrievalSlots = (maxOptions: number): number => Math.min(16, Math.floor(maxOptions / 3))

/** Ids reserved for the controls every menu gets at decision time. */
export const CONTROL_NONE = 'ctl:none'
export const CONTROL_BACK = 'ctl:back'

