// The map's leaves: every action, from the catalog and live state (split out of map.ts). Pure.
import type { Catalog } from './catalog.ts'
import { BOT_HINT, isBotWorkspace } from './bots.ts'
import { COMMAND_LABELS, PAGE_ALIASES, bestWorkspace, saidAs } from './map-names.ts'
import type { NavAction, NavNode, Snapshot, SnapWorkspace } from './map-types.ts'
import { OWN_PLUGIN, voiceControlAction } from './voice-controls.ts'

/** The leaves: every action, from the catalog and live state, plus what the focused workspace holds. */
export function leafNodes(snap: Snapshot, catalog: Catalog) {
  const nodes: Record<string, NavNode> = {}
  const add = (n: NavNode): string => {
    nodes[n.id] = n
    return n.id
  }

  // --- static: Orca's palette commands. Host API 1.11 lists them (and the callable plugin commands); before it, the catalog's built-in actions.
  // This plugin's own commands are offered only as the Voice panel controls, run in-process (voice-controls.ts).
  const known = new Map(catalog.actions.map((a) => [a.action, a]))
  const commandIds: string[] = []
  if (snap.commands) {
    for (const c of snap.commands) {
      const control = c.source === 'plugin' && c.pluginKey === OWN_PLUGIN ? voiceControlAction(c.id) : null
      if (c.source === 'plugin' && !control && (!c.callable || c.pluginKey === OWN_PLUGIN)) continue
      const builtin = c.source === 'orca' ? known.get(c.id) : undefined
      const action: NavAction = control ?? (builtin ? { type: 'commands.run', action: c.id } : { type: 'commands.execute', command: c.id })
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
    // Each workspace with a chat, by its newest chat's time (0 when unknown).
    const withChat = new Map<string | null, number>()
    for (const c of snap.chats) if (c.workspaceId) withChat.set(c.workspaceId, Math.max(withChat.get(c.workspaceId) ?? 0, c.at ?? 0))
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
  // Newest first (when known): "open the chat in X" takes the first of X's (shortcut.ts).
  const byNewest = [...snap.chats].sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  for (const c of byNewest) {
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

