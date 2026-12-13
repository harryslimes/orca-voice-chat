// The risk of everything voice-nav can do, in one place.
//
//   safe          moves the view or opens, focuses or shows something. Nothing to undo, no confirmation.
//   undoable      changes state, and undo.ts can record how to reverse it. No confirmation: the undo is the safety.
//   irreversible  answers an agent's prompt, deletes or changes something with no way back, or is a command
//                 nobody has classified. Needs a spoken yes first (confirm.ts).
//
// A command not listed here is irreversible: a new Orca command asks first until someone classifies it.
// Keep this table and the tests in eval/test-confirm-undo.ts in step.
import type { NavAction } from './map.ts'
import { TEST4_COMMANDS } from './commands-test4.ts'

export type Risk = 'safe' | 'undoable' | 'irreversible'

/** How an undoable command is reversed: running `command`, or running the same command again ('self', a toggle). */
export type Reverse = { command: string } | 'self'

export type CommandRisk =
  | { risk: 'safe' }
  | { risk: 'undoable'; reverse: Reverse; /** A sidebar: undo reads its state first, so only what the command changed is put back. */ sidebar?: boolean }
  | { risk: 'irreversible'; why: string }

/** Orca's palette commands (`commands.run`), by id. */
export const COMMAND_RISK: Record<string, CommandRisk> = {
  // Navigation and opening: safe.
  'worktree.history.back': { risk: 'safe' },
  'worktree.history.forward': { risk: 'safe' },
  'workspace.openBoard': { risk: 'safe' },
  'view.tasks': { risk: 'safe' },
  'view.plugins': { risk: 'safe' },
  // The app rail's views (Orca Dev feat/view-actions).
  'view.workspaces': { risk: 'safe' },
  'view.activity': { risk: 'safe' },
  'view.automations': { risk: 'safe' },
  'view.artifacts': { risk: 'safe' },
  'view.skills': { risk: 'safe' },
  'view.mobile': { risk: 'safe' },
  'view.space': { risk: 'safe' },
  'app.settings': { risk: 'safe' },
  // Right-sidebar panels, the runs tab and the cleanup review open a view; collapse, expand and zoom change
  // only the view (no content). Nothing to undo, so no confirmation.
  'sidebar.panel.vault': { risk: 'safe' },
  'sidebar.panel.workspaces': { risk: 'safe' },
  'sidebar.panel.prChecks': { risk: 'safe' },
  'sidebar.panel.botActivity': { risk: 'safe' },
  'sidebar.panel.botAutomations': { risk: 'safe' },
  'sidebar.panel.botConnectors': { risk: 'safe' },
  'sidebar.panel.botChats': { risk: 'safe' },
  'sidebar.panel.botPeople': { risk: 'safe' },
  'view.automationsRuns': { risk: 'safe' },
  'workspaceCleanup.review': { risk: 'safe' },
  'sidebar.projects.collapseAll': { risk: 'safe' },
  'sidebar.projects.expandAll': { risk: 'safe' },
  'zoom.in': { risk: 'safe' },
  'zoom.out': { risk: 'safe' },
  'zoom.reset': { risk: 'safe' },
  'worktree.palette': { risk: 'safe' },
  'worktree.quickOpen': { risk: 'safe' },
  'tab.nextAllTypes': { risk: 'safe' },
  'tab.previousAllTypes': { risk: 'safe' },
  'tab.nextSameType': { risk: 'safe' },
  'tab.previousSameType': { risk: 'safe' },
  'tab.previousRecent': { risk: 'safe' },
  'tab.nextTerminal': { risk: 'safe' },
  'tab.previousTerminal': { risk: 'safe' },
  'tab.reopenClosed': { risk: 'safe' },

  // Toggles and tab moves: the state changes, and the reverse is known.
  'sidebar.left.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.right.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.explorer.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.search.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.sourceControl.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.checks.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.ports.toggle': { risk: 'undoable', reverse: 'self', sidebar: true },
  'sidebar.sleepingWorkspaces.toggle': { risk: 'undoable', reverse: 'self' },
  'sidebar.childWorkspaces.toggle': { risk: 'undoable', reverse: 'self' },
  'dashboard.toggle': { risk: 'undoable', reverse: 'self' },
  'floatingTerminal.toggle': { risk: 'undoable', reverse: 'self' },
  'editor.toggleChangesView': { risk: 'undoable', reverse: 'self' },
  'pane.toggleMaximize': { risk: 'undoable', reverse: 'self' },
  'tab.moveLeft': { risk: 'undoable', reverse: { command: 'tab.moveRight' } },
  'tab.moveRight': { risk: 'undoable', reverse: { command: 'tab.moveLeft' } },
  // Closing a tab: tab.reopenClosed brings back the most recently closed one (the journal keeps the order).
  'tab.close': { risk: 'undoable', reverse: { command: 'tab.reopenClosed' } },

  // Renames and window size: no command gives the old state back.
  'tab.rename': { risk: 'irreversible', why: 'no command restores the old tab name' },
  'workspace.rename': { risk: 'irreversible', why: 'no command restores the old workspace name' },
  'floatingWorkspace.maximize': { risk: 'irreversible', why: 'no command restores the previous window size' },
  'floatingWorkspace.minimize': { risk: 'irreversible', why: 'no command restores the window it hid' },
  // A reload restarts the whole window, and an update check can start an install: both ask first.
  'app.forceReload': { risk: 'irreversible', why: 'reloads the whole window' },
  'app.checkForUpdates': { risk: 'irreversible', why: 'checks for an update, which can install one' },
  // Orca Dev feat/test4-host: server groups, the chats section, group by and sort by change only the view.
  ...Object.fromEntries(TEST4_COMMANDS.map((id) => [id, { risk: 'safe' } as const]))
}

/**
 * Plugin commands known to be safe (a plugin command is irreversible otherwise): voice-chat's Voice panel
 * controls, each a setting switched one way that its opposite switches back.
 */
export const SAFE_PLUGIN_COMMANDS: ReadonlySet<string> = new Set<string>(
  ['pinOn', 'pinOff', 'voiceOn', 'voiceOff', 'pushToTalk', 'openMic', 'patienceSnappy', 'patienceNormal', 'patiencePatient', 'muteSpeech', 'unmuteSpeech', 'openPanel'].map(
    (c) => `plugin:local.voice-chat/voice-chat.${c}`
  )
)

export type RiskOf = { risk: Risk; why: string; reverse?: Reverse; sidebar?: boolean }

/** An Orca palette command, by id: the table, else irreversible. */
export function orcaCommandRisk(id: string): RiskOf {
  const c = COMMAND_RISK[id]
  if (!c) return { risk: 'irreversible', why: `${id} is not in the risk table` }
  if (c.risk === 'safe') return { risk: 'safe', why: 'navigates or opens' }
  if (c.risk === 'irreversible') return { risk: 'irreversible', why: c.why }
  return { risk: 'undoable', why: 'changes state; undo can reverse it', reverse: c.reverse, sidebar: c.sidebar }
}

/** The Orca command an action runs, when it is one: `commands.run`, or a `commands.execute` of an Orca id (not a plugin's). */
export function orcaCommandOf(a: NavAction): string | null {
  if (a.type === 'commands.run') return a.action
  if (a.type === 'commands.execute' && !a.command.startsWith('plugin:')) return a.command
  return null
}

/** The risk of one action: the table above for Orca's commands, the rules below for the rest. */
export function riskOf(a: NavAction): RiskOf {
  const id = orcaCommandOf(a)
  if (id !== null) return orcaCommandRisk(id)
  switch (a.type) {
    case 'workspace.open':
    case 'project.open':
    case 'tabs.activate':
    case 'terminal.focus':
    case 'chat.open':
    case 'settings.open':
      return { risk: 'safe', why: 'opens or focuses a place' }
    case 'agent.launch':
      return { risk: 'safe', why: 'starts a new chat; nothing is lost' }
    case 'undo':
      return { risk: 'safe', why: 'reverses a recorded change' }
    case 'agent.respond':
      return { risk: 'irreversible', why: 'answers the agent: approving or denying is not undone' }
    case 'commands.execute':
      return SAFE_PLUGIN_COMMANDS.has(a.command) ? { risk: 'safe', why: 'a plugin command that declares itself safe' } : { risk: 'irreversible', why: 'a plugin command: its effect is unknown' }
    case 'commands.run':
      return orcaCommandRisk(a.action)
    case 'host.call':
      // Collapsing, hiding, the theme and opening a panel change only the view. project.remove only starts
      // Orca's own Remove Project flow, whose dialog asks first: one confirmation, Orca's, not two.
      return { risk: 'safe', why: a.method === 'project.remove' ? "opens Orca's remove dialog, which asks first" : 'changes only the view' }
  }
}
