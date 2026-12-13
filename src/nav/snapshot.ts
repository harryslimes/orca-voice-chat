// Live reads for the map: what the plugin API offers, plus chat tab names from Orca's profile.
import { execFile } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import type { SnapChat, SnapTab, SnapWorkspace, Snapshot } from './map.ts'
import { readChatTabs, readProfileValue } from './profile.ts'
import { withVoiceControls } from './voice-controls.ts'

export { readChatTabs, readProfileValue }

export type CliRunner = (args: string[], timeoutMs?: number) => Promise<unknown>

export function cliRunner(cli: string): CliRunner {
  return (args, timeoutMs = 5000) =>
    new Promise((resolve, reject) => {
      execFile(cli, [...args, '--json'], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
        if (err && !out) return reject(err)
        try {
          const j = JSON.parse(out) as { ok: boolean; result?: unknown; error?: { message?: string } }
          if (!j.ok) reject(new Error(j.error?.message ?? 'orca CLI failed'))
          else resolve(j.result)
        } catch (e) {
          reject(e)
        }
      })
    })
}

type CliWorktree = { id: string; repoId: string; displayName: string; branch?: string; path: string; lastActivityAt?: number; isArchived?: boolean }
type CliRepo = { id: string; displayName: string; kind?: string }

let envCache: string | null | undefined

/** The paired environment the desktop is showing, if any. */
export function runtimeEnvironment(): string | null {
  return envCache ?? null
}

type CliAgent = { orcaSessionId: string; kind: string; worktreeId?: string; title?: string; workspace?: string; updatedAt?: number }
type EnvData = { w: CliWorktree[]; r: CliRepo[]; a: CliAgent[] }
// Other servers' lists change rarely and an offline server costs a timeout: keep each for a minute.
const envReads = new Map<string, { at: number; data: EnvData | null }>()
const ENV_TTL_MS = 60_000

/**
 * The desktop app's plugin host lists only its own host's workspaces, not those of the paired
 * Orca servers (seen on 1.4.301-1.4.308). Read every paired server's worktrees and repos through
 * the CLI. The one on screen is found from the profile (or as the one holding the focused
 * workspace); the others are kept too, tagged with their server, so "take me to X" can say where
 * X is even though a plugin can't switch servers.
 */
export type CliChat = { workspaceId: string; sessionId: string; label: string; environment: string; at: number | null }

async function runtimeWorkspaces(run: CliRunner, focusedId: string | null, log: (m: string) => void): Promise<{ ws: SnapWorkspace[]; projects: { id: string; name: string }[]; chats: CliChat[] } | null> {
  const read = async (env: string, fresh: boolean): Promise<EnvData | null> => {
    const hit = envReads.get(env)
    if (!fresh && hit && Date.now() - hit.at < ENV_TTL_MS) return hit.data
    const data = await Promise.all([
      run(['worktree', 'list', '--environment', env]) as Promise<{ worktrees: CliWorktree[] }>,
      run(['repo', 'list', '--environment', env]) as Promise<{ repos: CliRepo[] }>,
      // Chats with their titles; the profile only knows the tabs this desktop has drawn.
      (run(['agent', 'list', '--environment', env]) as Promise<{ agents: CliAgent[] }>).catch(() => ({ agents: [] as CliAgent[] }))
    ])
      .then(([w, r, a]) => ({ w: w.worktrees, r: r.repos, a: a.agents }))
      .catch(() => null)
    envReads.set(env, { at: Date.now(), data })
    return data
  }
  try {
    const envs = ((await run(['environment', 'list'])) as { environments: { id: string; name: string }[] }).environments
    const shownPref = readProfileValue('activeWorkspaceExecutionHostId', log)?.replace(/^runtime:/, '')
    // The server on screen is read fresh; the others may come from the cache.
    const all = await Promise.all(envs.map(async (e) => ({ ...e, data: await read(e.id, e.id === shownPref || e.id === envCache) })))
    let shown = all.find((e) => e.id === shownPref && e.data)?.id
    shown ??= focusedId ? all.find((e) => e.data?.w.some((x) => x.id === focusedId))?.id : undefined
    shown ??= envCache ?? undefined
    envCache = shown ?? null
    log(`runtime workspaces: on screen ${shown ?? 'unknown'}; servers ${all.map((e) => `${e.name}${e.data ? `:${e.data.w.length}` : ':offline'}`).join(', ')}`)
    const ws: SnapWorkspace[] = []
    const projects: { id: string; name: string }[] = []
    const chats: CliChat[] = []
    for (const e of all) {
      if (!e.data) continue
      for (const a of e.data.a) {
        if (a.kind === 'chat' && a.worktreeId) chats.push({ workspaceId: a.worktreeId, sessionId: a.orcaSessionId, label: a.title || a.workspace || 'Chat', environment: e.id, at: a.updatedAt ?? null })
      }
      const repoName = new Map(e.data.r.map((r) => [r.id, r.displayName]))
      for (const r of e.data.r) if (!projects.some((p) => p.id === r.id)) projects.push({ id: r.id, name: r.displayName })
      for (const x of e.data.w) {
        if (x.isArchived) continue
        ws.push({
          id: x.id,
          name: x.displayName || x.path.split('/').pop() || x.id,
          kind: x.repoId.startsWith('folder') ? 'folder' : 'worktree',
          project: repoName.get(x.repoId) ?? null,
          projectId: x.repoId,
          path: x.path,
          branch: x.branch ? x.branch.replace(/^refs\/heads\//, '') : null,
          lastActivityAt: x.lastActivityAt ?? null,
          environment: e.id,
          server: e.name,
          elsewhere: e.id !== shown
        })
      }
    }
    return { ws, projects, chats }
  } catch (err) {
    log(`runtime workspaces: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** Stock Orca (before host API 1.11): the CLI for paired servers, the profile for tabs and chats. */
async function legacySnapshot(orca: OrcaWorkerApi, orcaVersion: string, log: (m: string) => void, run?: CliRunner): Promise<Snapshot> {
  const [wl, pl, ctx] = await Promise.all([
    orca.host.call('workspace.list', { includeStatus: true }),
    orca.host.call('project.list').catch(() => ({ projects: [], truncated: false })),
    orca.host.call('workspace.readContext').catch(() => null)
  ])
  const workspaces: SnapWorkspace[] = wl.workspaces.map((w) => ({
    id: w.id,
    name: w.name,
    kind: w.kind,
    project: w.project ?? null,
    projectId: w.projectId ?? null,
    path: w.path,
    branch: w.branch,
    state: w.status?.state,
    lastActivityAt: w.status?.lastActivityAt ?? null
  }))
  const projects = pl.projects.filter((p) => !p.hidden).map((p) => ({ id: p.id, name: p.name }))
  // readContext can be null while a paired server's workspace is on screen; the profile still
  // records which workspace that is.
  const focusId = ctx?.workspaceId ?? readProfileValue('activeWorktreeId', log)
  let cliChats: SnapChat[] = []
  if (run) {
    const extra = await runtimeWorkspaces(run, focusId, log)
    if (extra) {
      cliChats = extra.chats.map(({ workspaceId, sessionId, label, at }) => ({ workspaceId, sessionId, label, ...(at ? { at } : {}) }))
      for (const w of extra.ws) if (!workspaces.some((x) => x.id === w.id)) workspaces.push(w)
      for (const p of extra.projects) if (!projects.some((x) => x.id === p.id)) projects.push(p)
    }
  }
  const tabChats = readChatTabs(log).flatMap((c) => {
    // The profile keys tabs by "<repoId>::<path>" or "folder:<id>"; workspace.list by its own id.
    const path = c.worktreeId.includes('::') ? c.worktreeId.split('::').pop() : undefined
    const ws = workspaces.find((w) => w.id === c.worktreeId || (path && w.path === path))
    return ws ? [{ workspaceId: ws.id, sessionId: c.sessionId, label: c.label }] : []
  })
  // The CLI's titles win; profile tabs add chats it doesn't list (e.g. on the desktop's own host).
  const chats = [...cliChats.filter((c) => workspaces.some((w) => w.id === c.workspaceId))]
  for (const c of tabChats) if (!chats.some((x) => x.sessionId === c.sessionId)) chats.push(c)
  // readContext's id may be in either form too; normalise it to workspace.list's.
  let focused = ctx
  if (!ctx && focusId) {
    const ws = workspaces.find((w) => w.id === focusId)
    if (ws) focused = { workspaceId: ws.id, branch: ws.branch ?? '', displayName: ws.name, terminals: [] }
  }
  if (ctx) {
    const ws = workspaces.find((w) => w.id === ctx.workspaceId || (ctx.workspaceId?.includes('::') && w.path === ctx.workspaceId.split('::').pop()))
    focused = { ...ctx, workspaceId: ws?.id ?? ctx.workspaceId }
  }
  return {
    orcaVersion,
    modern: false,
    projects,
    workspaces,
    focused,
    chats
  }
}

/** Chat-tab and workspace reads per modern snapshot: the focused one, and this many recently active workspaces. */
const RECENT_TAB_READS = 40

/** Host API 1.11: one set of host reads covers paired servers, tabs, chats, Settings pages and commands. */
export async function readSnapshot(orca: OrcaWorkerApi, orcaVersion: string, log: (m: string) => void, run?: CliRunner): Promise<Snapshot> {
  if (!orca.host.has('tabs.list')) return legacySnapshot(orca, orcaVersion, log, run)
  const [wl, pl, ctx] = await Promise.all([
    orca.host.call('workspace.list', { includeStatus: true }),
    orca.host.call('project.list').catch(() => ({ projects: [], truncated: false, })),
    orca.host.call('workspace.readContext').catch(() => null)
  ])
  if (wl.skippedHosts?.length) log(`paired servers skipped: ${wl.skippedHosts.map((s) => `${s.hostId} (${s.reason})`).join(', ')}`)
  const workspaces: SnapWorkspace[] = wl.workspaces.map((w) => ({
    id: w.id,
    name: w.name,
    kind: w.kind,
    project: w.project ?? null,
    projectId: w.projectId ?? null,
    path: w.path,
    branch: w.branch,
    state: w.status?.state,
    lastActivityAt: w.status?.lastActivityAt ?? null,
    // Paired servers' rows carry their host; `workspace.open` takes their ids too (1.11).
    ...(w.hostId && w.hostId !== 'local' ? { server: serverLabel(w.hostId) } : {})
  }))
  const projects = pl.projects.filter((p) => !p.hidden).map((p) => ({ id: p.id, name: p.name }))
  const focusId = ctx?.workspaceId
  const focusTabs = focusId ? await listTabs(orca, focusId) : []
  // Paired servers' workspaces: workspace.list gives them no status (no activity time) and tabs.list and
  // agents.list see none of their chats (seen in the fifth live test: 141 of 142 rows without a time, no
  // chats at all). The CLI lists both, per server: without them a project's live workspace can't be told.
  const extra = run ? await runtimeWorkspaces(run, focusId ?? null, log) : null
  if (extra) mergeRuntimeTimes(workspaces, extra)
  // A paired server's tabs are not listed to a plugin; its chats come from the CLI (mergeRuntimeChats).
  const recent = [...workspaces].filter((w) => w.lastActivityAt && !(extra && w.id.startsWith('runtime:'))).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)).slice(0, RECENT_TAB_READS)
  const chats: SnapChat[] = []
  const seen = new Set<string>()
  const addChats = (tabs: SnapTab[]): void => {
    for (const t of tabs) {
      if (t.kind !== 'chat' || !t.agentSessionId || seen.has(t.agentSessionId)) continue
      seen.add(t.agentSessionId)
      chats.push({ workspaceId: t.workspaceId, sessionId: t.agentSessionId, label: t.label })
    }
  }
  addChats(focusTabs)
  for (let i = 0; i < recent.length; i += 8) {
    for (const tabs of await Promise.all(recent.slice(i, i + 8).map((w) => listTabs(orca, w.id)))) addChats(tabs)
  }
  // Agents running now in the focused workspace (agents.list with no workspaceId lists only that one's).
  const agents = (await orca.host.call('agents.list').catch(() => null))?.agents ?? []
  for (const a of agents) {
    if (!a.sessionId || seen.has(a.sessionId)) continue
    seen.add(a.sessionId)
    chats.push({ workspaceId: focusId ?? null, sessionId: a.sessionId, label: a.title || a.agent || 'Chat' })
  }
  if (extra) mergeRuntimeChats(workspaces, chats, seen, extra)
  // This plugin's Voice panel controls are offered whatever Orca says of them (voice-controls.ts).
  const commands = withVoiceControls(await orca.host.call('commands.list').then((r) => r.commands, () => undefined))
  const pages = await orca.host.call('settings.pages').then((r) => r.pages, () => undefined)
  const focused = ctx ? { ...ctx, workspaceId: ctx.workspaceId } : null
  if (focused?.workspaceId && !workspaces.some((w) => w.id === focused.workspaceId)) log(`focused workspace ${focused.workspaceId} is not in the list`)
  return { orcaVersion, modern: true, projects, workspaces, focused, chats, tabs: focusTabs, pages, commands }
}

// The CLI's view of the paired servers (CLI ids, per server) merged into the host's rows, whose ids are
// "runtime:<server>|<CLI id>". Exported for tests.
const hostRowOf = (workspaces: SnapWorkspace[]) => {
  const byId = new Map(workspaces.map((w) => [w.id, w]))
  return (env: string | undefined, id: string, path?: string): SnapWorkspace | undefined =>
    byId.get(`runtime:${env}|${id}`) ?? (path ? workspaces.find((w) => w.path === path && w.id.startsWith(`runtime:${env}|`)) : undefined)
}

/** Activity times the host's rows lack, from the CLI's worktree lists. */
export function mergeRuntimeTimes(workspaces: SnapWorkspace[], extra: { ws: SnapWorkspace[] }): void {
  const hostRow = hostRowOf(workspaces)
  for (const w of extra.ws) {
    const row = hostRow(w.environment, w.id, w.path)
    if (row && !row.lastActivityAt && w.lastActivityAt) row.lastActivityAt = w.lastActivityAt
  }
}

/** The chats the host's reads missed, by the host's workspace id; `at` for the ones they found. */
export function mergeRuntimeChats(workspaces: SnapWorkspace[], chats: SnapChat[], seen: Set<string>, extra: { ws: SnapWorkspace[]; chats: CliChat[] }): void {
  const hostRow = hostRowOf(workspaces)
  const cliWs = new Map(extra.ws.map((w) => [`${w.environment}|${w.id}`, w]))
  for (const c of extra.chats) {
    if (seen.has(c.sessionId)) {
      // Known from a tab: keep it, but learn when it was last active.
      const known = chats.find((x) => x.sessionId === c.sessionId)
      if (known && c.at && !known.at) known.at = c.at
      continue
    }
    const row = hostRow(c.environment, c.workspaceId, cliWs.get(`${c.environment}|${c.workspaceId}`)?.path)
    if (!row) continue
    seen.add(c.sessionId)
    chats.push({ workspaceId: row.id, sessionId: c.sessionId, label: c.label, ...(c.at ? { at: c.at } : {}) })
  }
}

async function listTabs(orca: OrcaWorkerApi, workspaceId: string): Promise<SnapTab[]> {
  try {
    const r = await orca.host.call('tabs.list', { workspaceId })
    return r.tabs.map((t) => ({ tabId: t.tabId, kind: t.kind, label: t.label, workspaceId, active: t.active, agentSessionId: t.agentSessionId }))
  } catch {
    return []
  }
}

/** "hostId" of a paired server's row, as a label for the hints. */
function serverLabel(hostId: string): string {
  if (hostId.startsWith('runtime:')) return 'paired server'
  if (hostId.startsWith('ssh:')) return `ssh ${hostId.slice(4)}`
  return hostId
}


/** Orca's app version: the environment Orca gives its processes, else `orca --version`. */
export async function orcaVersion(cli: string): Promise<string> {
  if (process.env.ORCA_APP_VERSION) return process.env.ORCA_APP_VERSION
  return new Promise((resolve) => {
    // Only a bare version counts: another `orca` (GNOME's screen reader) prints its own.
    execFile(cli, ['--version'], { timeout: 5000 }, (err, out) => resolve(!err && /^\d+\.\d+\.\d+\S*$/.test(out.trim()) ? out.trim() : 'unknown'))
  })
}
