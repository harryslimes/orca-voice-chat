// "Already there": asked for the place the person is in now, the answer is that, and nothing moves.
// Pure. Only places are checked (a workspace, a tab, a chat, a view, a Settings page): a command or
// a new chat is never "already" anything. The screen (blocks.ts) says where the person is.
import type { Screen } from './blocks.ts'
import { VIEW_COMMANDS, type NavAction } from './map.ts'
import { orcaCommandOf } from './risk.ts'

/** A view in front (ui.readState), or the workspace view: 'terminal' or nothing, both mean the workspaces are in front. */
const inWorkspaces = (s: Screen): boolean => !s.view || s.view === 'terminal'

/** Whether `a` is the place the screen already shows. */
export function alreadyHere(a: NavAction, s: Screen | undefined): boolean {
  if (!s) return false
  switch (a.type) {
    case 'settings.open':
      return s.view === 'settings' && (s.settingsPage ?? 'general') === (a.page ?? 'general')
    case 'commands.run':
    case 'commands.execute': {
      // An Orca command (commands.run, or commands.execute of an Orca id): the Settings window, or a view it opens.
      const cmd = orcaCommandOf(a)
      if (cmd === null) return false
      if (cmd === 'app.settings') return s.view === 'settings'
      const view = Object.keys(VIEW_COMMANDS).find((v) => VIEW_COMMANDS[v] === cmd)
      return view !== undefined && s.view === view
    }
    case 'workspace.open':
      return inWorkspaces(s) && s.focusedWorkspaceId === a.workspaceId
    case 'tabs.activate':
      return inWorkspaces(s) && !!s.activeTabId && s.activeTabId === a.tabId && (!a.workspaceId || s.focusedWorkspaceId === a.workspaceId)
    case 'chat.open':
      return inWorkspaces(s) && !!s.activeSessionId && s.activeSessionId === a.sessionId && (!a.workspaceId || s.focusedWorkspaceId === a.workspaceId)
    default:
      return false
  }
}
