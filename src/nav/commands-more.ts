// Spoken labels for the runnable actions Orca Dev added in feat/more-actions (b28c5d85fbe): the right-sidebar
// panels, the Automations runs tab, the Workspace Cleanup review, collapse and expand all projects, zoom, force
// reload and check for updates. The label is what the map shows. The phrases after the hint's colon answer
// exactly (exact.ts leafNames), so a phrase has no leading verb: "open" and "show" are taken off what was said.
// Risk classes are in risk.ts.
export const MORE_COMMAND_LABELS: Record<string, { label: string; hint: string }> = {
  'sidebar.panel.vault': {
    label: 'Agents in right sidebar',
    hint: "the right sidebar's agents panel: agents in right sidebar, agents panel, agent sessions, session history"
  },
  'sidebar.panel.workspaces': {
    label: 'Attached worktrees in right sidebar',
    hint: "the right sidebar's attached worktrees panel: attached worktrees in right sidebar, attached worktrees, attached folders, worktrees panel"
  },
  'sidebar.panel.prChecks': {
    label: 'PR checks in right sidebar',
    hint: "the right sidebar's PR checks panel: pr checks in right sidebar, pr checks panel, pull request checks, review checks"
  },
  'sidebar.panel.botActivity': {
    label: 'Bot activity in right sidebar',
    hint: "the right sidebar's bot activity panel: bot activity in right sidebar, bot activity, bot home activity, home activity"
  },
  'sidebar.panel.botAutomations': {
    label: 'Bot automations in right sidebar',
    hint: "the right sidebar's bot automations panel: bot automations in right sidebar, bot automations, bot automation panel"
  },
  'sidebar.panel.botConnectors': {
    label: 'Connectors in right sidebar',
    hint: "the right sidebar's connectors panel: connectors in right sidebar, connectors in the right sidebar, bot connectors, connectors panel, plugins panel"
  },
  'sidebar.panel.botChats': {
    label: 'Bot chats in right sidebar',
    hint: "the right sidebar's bot chats panel: bot chats in right sidebar, chats in right sidebar, bot conversations, conversations panel"
  },
  'sidebar.panel.botPeople': {
    label: 'Bot people in right sidebar',
    hint: "the right sidebar's people panel: people in right sidebar, bot people, teammates panel, bot access, people panel"
  },
  'view.automationsRuns': {
    label: 'Automation runs',
    hint: 'the automations runs tab: runs, automation runs, automations runs, run history'
  },
  'workspaceCleanup.review': {
    label: 'Review workspaces for cleanup',
    hint: 'the workspace cleanup review: review workspace, review workspaces, workspace cleanup, review for cleanup'
  },
  'sidebar.projects.collapseAll': {
    label: 'Collapse all projects',
    hint: 'the projects in the sidebar: collapse all projects, collapse projects, fold projects'
  },
  'sidebar.projects.expandAll': {
    label: 'Expand all projects',
    hint: 'the projects in the sidebar: expand all projects, expand projects, unfold projects'
  },
  'zoom.in': { label: 'Zoom in', hint: "the app's zoom: zoom in, make text bigger, bigger text, increase zoom" },
  'zoom.out': { label: 'Zoom out', hint: "the app's zoom: zoom out, make text smaller, smaller text, decrease zoom" },
  'zoom.reset': { label: 'Reset zoom', hint: "the app's zoom: reset zoom, zoom reset, normal zoom, default zoom, actual size" },
  'app.forceReload': { label: 'Force reload', hint: "Orca's window: force reload, reload the window, hard reload" },
  'app.checkForUpdates': { label: 'Check for updates', hint: "Orca's updates: check for updates, new version, software update" }
}
