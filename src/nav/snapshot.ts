// Live reads for the map: what the plugin API offers, plus chat tab names from Orca's profile.
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { SnapChat, SnapTab, SnapWorkspace, Snapshot } from './map.ts'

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

type CliAgent = { orcaSessionId: string; kind: string; worktreeId?: string; title?: string; workspace?: string }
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
async function runtimeWorkspaces(run: CliRunner, focusedId: string | null, log: (m: string) => void): Promise<{ ws: SnapWorkspace[]; projects: { id: string; name: string }[]; chats: { workspaceId: string; sessionId: string; label: string }[] } | null> {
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
    const chats: { workspaceId: string; sessionId: string; label: string }[] = []
    for (const e of all) {
      if (!e.data) continue
      for (const a of e.data.a) {
        if (a.kind === 'chat' && a.worktreeId) chats.push({ workspaceId: a.worktreeId, sessionId: a.orcaSessionId, label: a.title || a.workspace || 'Chat' })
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
  let cliChats: { workspaceId: string; sessionId: string; label: string }[] = []
  if (run) {
    const extra = await runtimeWorkspaces(run, focusId, log)
    if (extra) {
      cliChats = extra.chats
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
  const recent = [...workspaces].filter((w) => w.lastActivityAt).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)).slice(0, RECENT_TAB_READS)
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
  // Agents running now, which may sit in a workspace the tab reads above did not reach.
  const agents = (await orca.host.call('agents.list').catch(() => null))?.agents ?? []
  for (const a of agents) {
    if (!a.sessionId || seen.has(a.sessionId)) continue
    seen.add(a.sessionId)
    chats.push({ workspaceId: null, sessionId: a.sessionId, label: a.title || a.agent || 'Chat' })
  }
  const commands = await orca.host.call('commands.list').then((r) => r.commands, () => undefined)
  const pages = await orca.host.call('settings.pages').then((r) => r.pages, () => undefined)
  const focused = ctx ? { ...ctx, workspaceId: ctx.workspaceId } : null
  if (focused?.workspaceId && !workspaces.some((w) => w.id === focused.workspaceId)) log(`focused workspace ${focused.workspaceId} is not in the list`)
  return { orcaVersion, modern: true, projects, workspaces, focused, chats, tabs: focusTabs, pages, commands }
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

type Row = { part_key: string; payload: string }

/**
 * Chat tabs and their labels. Orca's plugin API has no tab list, so this reads the desktop
 * profile database read-only, as the voice-chat plugin does for the active tab. Private storage,
 * not an API: on any failure it returns nothing and the map just has no chat entries.
 */
export function readChatTabs(log: (m: string) => void, userData = process.env.ORCA_USER_DATA_PATH): { worktreeId: string; sessionId: string; label: string }[] {
  const db = profileDb(userData)
  if (!db) return []
  try {
    const mod = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(s: string): { all(): unknown[] }; close(): void } }
      | undefined
    if (!mod) return []
    const handle = new mod.DatabaseSync(db, { readOnly: true })
    try {
      const rows = handle.prepare("select part_key, payload from profile_state_document_parts where part_key like '%\"unifiedTabs\"%'").all() as Row[]
      const out: { worktreeId: string; sessionId: string; label: string }[] = []
      const seen = new Set<string>()
      for (const r of rows) {
        let tabs: unknown
        try {
          tabs = JSON.parse(r.payload)
        } catch {
          continue
        }
        if (!Array.isArray(tabs)) continue
        for (const t of tabs as Record<string, unknown>[]) {
          if (t.contentType !== 'agent-session' || typeof t.entityId !== 'string' || typeof t.worktreeId !== 'string') continue
          if (seen.has(t.entityId)) continue
          seen.add(t.entityId)
          const label = typeof t.customLabel === 'string' && t.customLabel ? t.customLabel : typeof t.label === 'string' ? t.label : ''
          out.push({ worktreeId: t.worktreeId, sessionId: t.entityId, label })
        }
      }
      return out
    } finally {
      handle.close()
    }
  } catch (err) {
    log(`chat tabs: can't read Orca's profile (${err instanceof Error ? err.message : String(err)})`)
    return []
  }
}

/** A top-level value of the desktop profile (e.g. activeWorktreeId), read-only; null if unreadable. */
export function readProfileValue(name: string, log: (m: string) => void, userData = process.env.ORCA_USER_DATA_PATH): string | null {
  const db = profileDb(userData)
  if (!db) return null
  try {
    const mod = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
      | { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(s: string): { get(k: string): unknown }; close(): void } }
      | undefined
    if (!mod) return null
    const handle = new mod.DatabaseSync(db, { readOnly: true })
    try {
      const row = handle.prepare('select payload from profile_state_document_parts where part_key = ?').get(JSON.stringify([name])) as { payload?: string } | undefined
      const v = row?.payload ? (JSON.parse(row.payload) as unknown) : null
      return typeof v === 'string' ? v : null
    } finally {
      handle.close()
    }
  } catch (err) {
    log(`profile ${name}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

function profileDb(userData?: string): string | null {
  if (!userData) return null
  const dir = join(userData, 'profiles')
  const preferred = join(dir, 'local-default', 'profile-state.db')
  if (existsSync(preferred)) return preferred
  try {
    for (const p of readdirSync(dir)) if (existsSync(join(dir, p, 'profile-state.db'))) return join(dir, p, 'profile-state.db')
  } catch {
    /* none */
  }
  return null
}

/** Orca's app version: the environment Orca gives its processes, else `orca --version`. */
export async function orcaVersion(cli: string): Promise<string> {
  if (process.env.ORCA_APP_VERSION) return process.env.ORCA_APP_VERSION
  return new Promise((resolve) => {
    // Only a bare version counts: another `orca` (GNOME's screen reader) prints its own.
    execFile(cli, ['--version'], { timeout: 5000 }, (err, out) => resolve(!err && /^\d+\.\d+\.\d+\S*$/.test(out.trim()) ? out.trim() : 'unknown'))
  })
}
