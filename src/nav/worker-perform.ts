// Performing a pick: a palette command (checking the sidebar first), a workspace, tab or chat, a new chat,
// a Settings page, an answer to an agent, a host method (host.call), a Voice panel control. Split out of worker.ts.
import type { OrcaWorkerApi } from 'orca/worker'
import type { NavAction, NavNode } from './map.ts'
import { runtimeEnvironment, type CliRunner } from './snapshot.ts'
import { openPending, type Pending } from './confirm.ts'
import { hasNoChat, type OpenChat } from './open-chat.ts'
import { RIGHT_TAB } from './undo.ts'
import { hostCall } from './worker-history.ts'
import { runVoiceControl } from './voice-controls.ts'
import { createWorkspaceArgs, pairedProject } from './new-workspace.ts'

/** A move that can't be made from here (another server): said, not an error. */
export class Blocked extends Error {}

let orca: OrcaWorkerApi
let deps: { run: () => CliRunner | undefined }
/** What the last plugin command or host action answered, when it is a sentence to say. */
let commandSaid: string | null = null

export function initPerform(api: OrcaWorkerApi, d: typeof deps): void {
  orca = api
  deps = d
}

/** The sentence the last perform left to say, if any (read once per turn). */
export const saidByCommand = (): string | null => commandSaid

/**
 * A workspace opened with no chat in it (the setting openWithoutChat): "offer" asks "Start a chat there?"
 * (a yes runs it, through the confirmation window), "start" starts one. The default does nothing.
 */
export async function afterOpen(workspaceId: string, label: string, mode: OpenChat, now: number): Promise<{ spoken: string; pending?: Pending } | null> {
  if (mode === 'open') return null
  const tabs = await orca.host.call('tabs.list', { workspaceId }).catch(() => null)
  if (!hasNoChat(tabs)) return null
  const launch: NavNode = { id: `new:ws:${workspaceId}`, kind: 'action', label: `New chat in ${label}`, action: { type: 'agent.launch', workspaceId, agent: 'claude' }, source: 'live' }
  if (mode === 'start') {
    await perform(launch.action!)
    return { spoken: `Started a new chat in ${label}` }
  }
  const pending: Pending = { ...openPending(launch, 'safe', 'unsure', now), question: `Confirm: start a chat in ${label}?`, done: `Started a new chat in ${label}` }
  return { spoken: `Now in ${label}. Confirm: start a chat there?`, pending }
}

/**
 * Runs a palette action. "Close" and "open" check the sidebar first (host API 1.11's ui.readState),
 * so "close the ports panel" leaves it closed when it already is; a plain toggle just toggles.
 */
export async function runCommand(action: string, utterance: string): Promise<string> {
  const want = /\b(close|hide|dismiss|shut)\b/i.test(utterance) ? 'close' : /\b(open|show|bring)\b/i.test(utterance) ? 'open' : null
  const tab = RIGHT_TAB[action]
  if (orca.host.has('ui.readState') && (tab || action === 'sidebar.left.toggle' || action === 'sidebar.right.toggle')) {
    const ui = await orca.host.call('ui.readState')
    if (tab) {
      // A tab's own toggle never closes it (Orca shows the tab), so closing is the right sidebar's toggle.
      if (ui.rightSidebarOpen && ui.rightSidebarTab === tab) {
        if (want === 'open') return `already open (${action})`
        await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
        return `closed the ${tab} sidebar`
      }
      if (want === 'close') return `already closed (${action})`
    } else {
      const open = action === 'sidebar.left.toggle' ? ui.leftSidebarOpen : ui.rightSidebarOpen
      if (want && (want === 'open') === open) return `already ${want === 'open' ? 'open' : 'closed'} (${action})`
    }
  }
  await orca.host.call('commands.run', { action: action as never })
  return `ran ${action}`
}

export async function perform(a: NavAction, utterance = ''): Promise<string> {
  switch (a.type) {
    case 'commands.run':
      return runCommand(a.action, utterance)
    case 'commands.execute': {
      const r = (await orca.host.call('commands.execute', { command: a.command })) as { result?: unknown }
      // A plugin command that answers with a sentence ("Speech muted") is what is said back.
      commandSaid = typeof r?.result === 'string' && r.result.length <= 80 ? r.result : null
      return `ran ${a.command}`
    }
    case 'workspace.open':
      if (a.elsewhere) throw new Blocked(`It's on the ${a.server ?? 'other'} server. Orca doesn't let plugins switch servers: switch to ${a.server ?? 'it'} in Orca, then ask again.`)
      return openWorkspace(a.workspaceId)
    case 'terminal.focus': {
      const r = await orca.host.call('terminal.focus', { terminalId: a.terminalId })
      return r.focused ? `focused terminal ${a.terminalId}` : `asked to focus terminal ${a.terminalId} (Orca did not confirm)`
    }
    case 'tabs.activate': {
      await orca.host.call('tabs.activate', { tabId: a.tabId, ...(a.workspaceId ? { workspaceId: a.workspaceId } : {}) })
      return `focused tab ${a.tabId}`
    }
    case 'chat.open':
      if (orca.host.has('agent.open')) {
        await orca.host.call('agent.open', { sessionId: a.sessionId })
        return `opened chat ${a.sessionId}`
      }
      // Stock Orca: no plugin API focuses a chat tab; the nearest is its workspace.
      if (a.elsewhere) throw new Blocked(`It's on the ${a.server ?? 'other'} server. Orca doesn't let plugins switch servers: switch to ${a.server ?? 'it'} in Orca, then ask again.`)
      if (!a.workspaceId) throw new Error('this chat has no workspace')
      return openWorkspace(a.workspaceId)
    case 'agent.launch': {
      // Orca's agent.launch starts a terminal unless asked for a chat (kind is newer than the typings).
      const r = (await orca.host.call('agent.launch', { workspaceId: a.workspaceId, agent: a.agent, kind: 'chat' } as never)) as { terminalId: string | null }
      return r.terminalId === null ? `started a ${a.agent} chat in ${a.workspaceId}` : `started ${a.agent} in ${a.workspaceId} (terminal ${r.terminalId})`
    }
    case 'workspace.create': {
      const r = await createWorkspace(a)
      commandSaid = r.said
      return r.performed
    }
    case 'project.open':
      await orca.host.call('project.open', { projectId: a.projectId })
      return `opened project ${a.projectId}`
    case 'settings.open':
      await orca.host.call('settings.open', { page: a.page })
      return `opened settings ${a.page}`
    case 'agent.respond':
      await orca.host.call('agent.respond', { orcaSessionId: a.orcaSessionId, promptId: a.promptId, optionId: a.optionId })
      return `answered ${a.optionId}`
    case 'undo':
      throw new Error('an undo is run by the turn (reverse), not by perform')
    case 'voice.control': {
      // The Voice panel's own controls, run in-process (voice-controls.ts): what they answer is said back.
      const r = await runVoiceControl(a.control)
      commandSaid = r.length <= 80 ? r : null
      return `ran voice control ${a.control}`
    }
    case 'host.call':
      // A host method the typings may not name yet (feat/test4-host): the turn checked the host has it.
      await hostCall(a.method, a.params)
      commandSaid = a.done
      return `called ${a.method}`
  }
}

/**
 * workspace.open knows only the desktop's own host. A workspace of the paired Orca server it
 * shows is refused ("no workspace has this id"); then ask that server through the CLI.
 */
export async function openWorkspace(workspaceId: string): Promise<string> {
  try {
    await orca.host.call('workspace.open', { workspaceId })
    return `opened workspace ${workspaceId}`
  } catch (err) {
    const env = runtimeEnvironment()
    const run = deps.run()
    if (!env || !run) throw err
    const r = (await run(['worktree', 'activate', '--worktree', `id:${workspaceId}`, '--environment', env], 15000)) as { activated?: boolean; hostWindow?: string }
    return `workspace.open refused (${err instanceof Error ? err.message : String(err)}); CLI activate on ${env}: activated=${r.activated}, hostWindow=${r.hostWindow}`
  }
}


/**
 * A new worktree workspace with a chat, then shown. This desktop's own projects go through the host
 * (workspace.create, then agent.launch as a chat, then workspace.open); a paired server's through its CLI
 * (orca worktree create --agent --surface chat --activate), which the host's workspace.create doesn't reach.
 */
async function createWorkspace(a: Extract<NavAction, { type: 'workspace.create' }>): Promise<{ performed: string; said: string }> {
  const paired = pairedProject(a.projectId)
  if (paired) {
    const run = deps.run()
    if (!run) throw new Error("can't create a workspace on a paired server without Orca's CLI")
    // Setup and the agent's start can take a while.
    const r = (await run(createWorkspaceArgs(a, paired), 180000)) as { worktree?: { id?: string; displayName?: string }; worktreeId?: string }
    const id = r?.worktree?.id ?? r?.worktreeId
    if (id) await openWorkspace(`runtime:${paired.environment}|${id}`).catch(() => undefined)
    const name = r?.worktree?.displayName || a.name
    return { performed: `created workspace ${id ?? a.name} on ${paired.environment} (CLI)`, said: `Created workspace ${name} in ${a.project}, with a Claude chat` }
  }
  if (!orca.host.has('workspace.create')) throw new Error("this Orca can't create a workspace for a plugin")
  const r = await orca.host.call('workspace.create', { projectId: a.projectId, name: a.name, open: true })
  let chat = 'with a Claude chat'
  try {
    await orca.host.call('agent.launch', { workspaceId: r.workspaceId, agent: a.agent, kind: 'chat' } as never)
  } catch (err) {
    orca.log(`new workspace ${r.workspaceId}: chat not started: ${err instanceof Error ? err.message : String(err)}`)
    chat = "but its chat didn't start"
  }
  await openWorkspace(r.workspaceId).catch(() => undefined)
  return { performed: `created workspace ${r.workspaceId}`, said: `Created workspace ${a.name} in ${a.project}, ${chat}` }
}
