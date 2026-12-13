// Spoken labels and risk for the sidebar commands Orca Dev adds in feat/test4-host: collapse and expand the
// server groups of the Projects view, expand and collapse the sidebar's Chats section, and one command per
// option of the workspace options menu's Group by and Sort by (the menu's own option keys). They reach the
// map only when the host lists them (commands.list), so an older Orca shows none of them. The phrases after
// the hint's colon answer exactly (exact.ts leafNames). All change only the view: safe.

/** Group by: the workspace options menu's keys and their labels (WORKSPACE_GROUP_BY_CHOICES). */
export const GROUP_BY: Record<string, string> = { none: 'None', 'workspace-status': 'Status', 'pr-status': 'PR', repo: 'Project' }
/** Sort by: the menu's keys and labels (WORKSPACE_SORT_BY_CHOICES). */
export const SORT_BY: Record<string, string> = { name: 'Name', smart: 'Agent Activity', recent: 'Recent', repo: 'Project', manual: 'Manual' }

const SAID_GROUP: Record<string, string> = { none: 'nothing, no grouping, none', 'workspace-status': 'status, workspace status', 'pr-status': 'pr, pr status, pull request', repo: 'project, repo, repository' }
const SAID_SORT: Record<string, string> = { name: 'name, alphabetical', smart: 'agent activity, activity, smart', recent: 'recent, recently used, most recent', repo: 'project, repo', manual: 'manual, manually' }

function choices(prefix: 'groupBy' | 'sortBy', table: Record<string, string>, said: Record<string, string>, verb: string) {
  const out: Record<string, { label: string; hint: string }> = {}
  for (const [key, label] of Object.entries(table)) {
    const ways = said[key].split(', ')
    const phrases = ways.flatMap((w) => [`${verb} ${w}`, `${verb.replace(/ by$/, '')} workspaces by ${w}`])
    out[`sidebar.${prefix}.${key}`] = { label: `${prefix === 'groupBy' ? 'Group' : 'Sort'} workspaces by ${label}`, hint: `the workspace options menu's ${prefix === 'groupBy' ? 'group by' : 'sort by'}: ${phrases.join(', ')}` }
  }
  return out
}

export const TEST4_COMMAND_LABELS: Record<string, { label: string; hint: string }> = {
  'sidebar.serverGroups.collapseAll': {
    label: 'Collapse server groups',
    hint: 'the projects view grouped by server: collapse server groups, collapse servers, collapse projects by server, collapse all servers, fold servers'
  },
  'sidebar.serverGroups.expandAll': {
    label: 'Expand server groups',
    hint: 'the projects view grouped by server: expand server groups, expand servers, expand projects by server, expand all servers, unfold servers'
  },
  'sidebar.chats.expand': {
    label: 'Expand chats in the sidebar',
    hint: "the sidebar's chats section: expand chats, expand the chats, show chats in the sidebar, expand chats in the sidebar, expand the chats in the sidebar, open the chats section"
  },
  'sidebar.chats.collapse': {
    label: 'Collapse chats in the sidebar',
    hint: "the sidebar's chats section: collapse chats, collapse the chats, hide chats in the sidebar, collapse chats in the sidebar, collapse the chats in the sidebar, close the chats section"
  },
  ...choices('groupBy', GROUP_BY, SAID_GROUP, 'group by'),
  ...choices('sortBy', SORT_BY, SAID_SORT, 'sort by')
}

/** The ids above: each changes only the view, so each is safe (risk.ts). */
export const TEST4_COMMANDS: readonly string[] = Object.keys(TEST4_COMMAND_LABELS)
