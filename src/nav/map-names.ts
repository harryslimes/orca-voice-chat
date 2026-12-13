// What the map calls things: spoken names, palette command labels, the app's views, Settings page aliases
// (split out of map.ts, which re-exports them). Pure.
import { MORE_COMMAND_LABELS } from './commands-more.ts'
import { TEST4_COMMAND_LABELS } from './commands-test4.ts'
import type { SnapWorkspace } from './map-types.ts'

/**
 * A name as it is said: "voice-chat" -> "voice chat", "snomed/snowstorm-lite" -> "snomed snowstorm lite".
 * Speech-to-text writes the spoken words, so a hint with them lets the decision model match "the Voice Chat project".
 */
export function spokenName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[-_/.]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** ` ("voice chat")` when the spoken form differs from the written name, else nothing. */
export const saidAs = (name: string): string => (spokenName(name) !== name.toLowerCase() ? ` ("${spokenName(name)}")` : '')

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

/** The checkout a project's other workspaces branch from: "main", "master" and the like. */
export const isPrimaryCheckout = (w: SnapWorkspace): boolean => /^(main|master|develop|trunk)$/i.test(w.name) || (!!w.branch && w.name === w.branch && /^(main|master|develop|trunk)$/i.test(w.branch))

/**
 * A project's workspace to go to: one with a chat (an agent session), the most recently active of them, else
 * the most recently active. `withChat` is a set of workspace ids, or their newest chat's time. On a tie (no
 * times known: a paired server's rows), a worktree wins over the primary checkout, whose name says least.
 */
export function bestWorkspace(own: SnapWorkspace[], withChat: Set<string | null> | Map<string | null, number>): SnapWorkspace {
  const chatAt = (w: SnapWorkspace): number => (withChat instanceof Map ? (withChat.get(w.id) ?? 0) : 0)
  const recent = (a: SnapWorkspace, b: SnapWorkspace) =>
    Math.max(chatAt(b), b.lastActivityAt ?? 0) - Math.max(chatAt(a), a.lastActivityAt ?? 0) || Number(isPrimaryCheckout(a)) - Number(isPrimaryCheckout(b))
  const chatted = own.filter((w) => withChat.has(w.id)).sort(recent)
  return chatted[0] ?? [...own].sort(recent)[0]
}

export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'x'
}

