// "New workspace in <project>": a new worktree workspace in a Git project, with a Claude chat started in it,
// then shown. Orca's word is workspace; a Git project's workspaces are worktrees, so "new worktree" means the
// same. Read from the words, before the model (turn.ts), like the project actions in host-actions.ts. It
// creates something (a branch and a worktree on disk), so it always asks first (risk.ts). Pure: the worker
// performs it (worker-perform.ts, 'workspace.create').
import type { NavMap, NavNode } from './map.ts'
import { projectByName } from './host-actions.ts'

export type NewWorkspaceIntent = { project: string | null; name: string | null }

const plain = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[.,!?;:"]+/g, ' ')
    .replace(/\b(?:um+|uh+|okay|ok|hey|orca|please|now|just|so|can you|could you|i want to|i'd like to|let's)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

/**
 * "new workspace in X", "create a new worktree for X", "make a workspace in the X project", "add a worktree to X",
 * "create a workspace" (no project: the one on screen), "... called Y" names it.
 */
const NEW_WS =
  /^(?:(?:create|make|add|start|open|spin up|set up|begin)\s+)?(?:a |an |another )?(?:new |fresh )?(?:git )?(?:workspace|worktree)(?:\s+(?:in|for|on|to|from|of)\s+(?:the )?(.+?))?(?:\s+(?:project|repo|repository))?(?:\s+(?:called|named)\s+(.+))?$/

/** The words' request for a new workspace, or null. "open workspace X" and "new chat" are not one. */
export function newWorkspaceIntent(utterance: string): NewWorkspaceIntent | null {
  const t = plain(utterance)
  // A verb or "new" must be said: "open the workspace in X" or "worktree for X" alone is a place.
  if (!/^(?:create|make|add|spin up|set up)\b/.test(t) && !/\b(?:new|fresh|another)\s+(?:git\s+)?(?:workspace|worktree)\b/.test(t)) return null
  const m = NEW_WS.exec(t)
  if (!m) return null
  let project = m[1]?.trim() || null
  let name = m[2]?.trim() || null
  // "new workspace called Y in X": the name came first.
  const inside = project ? /^(.+?)\s+(?:called|named)\s+(.+)$/.exec(project) : null
  if (inside) [project, name] = [inside[1], inside[2]]
  const calledFirst = !project && name ? /^(.+?)\s+(?:in|for|on)\s+(?:the )?(.+?)(?:\s+(?:project|repo|repository))?$/.exec(name) : null
  if (calledFirst) [name, project] = [calledFirst[1], calledFirst[2]]
  return { project, name }
}

/** A workspace name Orca accepts, from what was said; else one from the time ("voice-1213-2104"). */
export function workspaceName(said: string | null, now: number): string {
  const slug = (said ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
  if (slug) return slug
  const d = new Date(now)
  const p = (n: number) => String(n).padStart(2, '0')
  return `voice-${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

/** The project of the workspace on screen, by the map's workspace leaf. */
function focusedProject(map: NavMap, focusedWorkspaceId: string | null | undefined): { id: string; name: string } | null {
  const ws = focusedWorkspaceId ? map.nodes[`ws:${focusedWorkspaceId}`] : undefined
  const pid = ws?.project
  if (!pid) return null
  const name = map.nodes[`new:${pid}`]?.label.replace(/^New chat in /, '') ?? /(?:^|, )project (.+?)(?: \(".*?"\))?(?:,|$)/.exec(ws.hint ?? '')?.[1]
  return name ? { id: pid, name } : null
}

/**
 * The node that creates it, what to say instead, or null when the words don't name a known project (the
 * turn goes on to the shortcuts and the model). A folder is not a Git project: it has no worktrees.
 */
export function newWorkspaceNode(map: NavMap, intent: NewWorkspaceIntent, now: number, focusedWorkspaceId?: string | null): { node: NavNode } | { cannot: string } | null {
  const p = intent.project ? projectByName(map, intent.project) : focusedProject(map, focusedWorkspaceId)
  if (!p) return intent.project ? null : { cannot: 'Which project? Say: new workspace in, and the project' }
  if (/(?:^|\|)folder:/.test(p.id)) return { cannot: `${p.name} is a folder, not a Git project: it can't have another workspace` }
  const name = workspaceName(intent.name, now)
  return {
    node: {
      id: `create:ws:${p.id}`,
      kind: 'action',
      label: `New workspace ${name} in ${p.name}, with a Claude chat`,
      hint: 'creates a new worktree workspace and starts a Claude chat in it',
      action: { type: 'workspace.create', projectId: p.id, project: p.name, name, agent: 'claude' },
      source: 'live'
    }
  }
}

/** "runtime:<server>|<id>": a paired Orca server's project, by the server and its own id. */
export function pairedProject(projectId: string): { environment: string; repoId: string } | null {
  const m = /^runtime:([^|]+)\|(.+)$/.exec(projectId)
  return m ? { environment: m[1], repoId: m[2] } : null
}

/** The CLI call that creates a paired server's workspace, with a chat in it, and shows it. Exported for tests. */
export function createWorkspaceArgs(a: { name: string; agent: string }, paired: { environment: string; repoId: string }): string[] {
  return ['worktree', 'create', '--name', a.name, '--repo', `id:${paired.repoId}`, '--agent', a.agent, '--surface', 'chat', '--activate', '--environment', paired.environment]
}
