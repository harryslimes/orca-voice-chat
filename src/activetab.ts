// Which chat tab is in front in a workspace. Orca's plugin API only says which workspace is
// focused, so a workspace with several chats sent voice to the most recently active one, often not
// the one on screen. The desktop app saves each workspace's active tab in its profile database
// (within ~150 ms of a click); read it from there, read-only. This is Orca's private storage, not
// an API: when it can't be read, or its shape changes, this answers null and voice falls back to
// the most recently active chat.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// The tab ids Orca stores for a chat: "structured-agent-session-<id>" (older: "agent-session:<id>").
export function chatSessionOfTab(tabId: unknown): string | null {
  if (typeof tabId !== 'string') return null
  const m = /^(?:structured-agent-session-|agent-session:)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(tabId)
  return m ? m[1] : null
}

export type TabRow = { part_key: string; payload: string }

// From the saved parts, the chat in front in `worktreeId`. The same worktree can appear under
// more than one host entry; a chat answer wins over a terminal or nothing.
export function activeChatFrom(rows: TabRow[], worktreeId: string): string | null {
  for (const r of rows) {
    let key: unknown
    try {
      key = JSON.parse(r.part_key)
    } catch {
      continue
    }
    if (!Array.isArray(key) || key.length < 2) continue
    if (key[key.length - 1] !== worktreeId || key[key.length - 2] !== 'activeTabIdByWorktree') continue
    let value: unknown
    try {
      value = JSON.parse(r.payload)
    } catch {
      continue
    }
    const id = chatSessionOfTab(value)
    if (id) return id
  }
  return null
}

export function profileDb(userData = process.env.ORCA_USER_DATA_PATH): string | null {
  if (!userData) return null
  const dir = join(userData, 'profiles')
  const preferred = join(dir, 'local-default', 'profile-state.db')
  if (existsSync(preferred)) return preferred
  try {
    for (const p of readdirSync(dir)) if (existsSync(join(dir, p, 'profile-state.db'))) return join(dir, p, 'profile-state.db')
  } catch {
    /* no profiles */
  }
  return null
}

type Statement = { all(...args: unknown[]): unknown[] }
type Db = { prepare(sql: string): Statement; close(): void }

export class ActiveTabReader {
  private db: Db | null = null
  private stmt: Statement | null = null
  private failed = false

  constructor(
    private readonly path: string | null = profileDb(),
    private readonly log: (m: string) => void = () => undefined,
    private readonly open: (path: string) => Db = openSqlite
  ) {}

  // The chat in front in this workspace, or null (not a chat, or unknown).
  chatIn(worktreeId: string): string | null {
    if (this.failed || !this.path) return null
    try {
      if (!this.stmt) {
        this.db = this.open(this.path)
        this.stmt = this.db.prepare(
          "select part_key, payload from profile_state_document_parts where part_key like '%activeTabIdByWorktree%'"
        )
      }
      return activeChatFrom(this.stmt.all() as TabRow[], worktreeId)
    } catch (err) {
      this.failed = true
      this.log(`active tab: can't read Orca's profile (${err instanceof Error ? err.message : String(err)}); using the newest chat`)
      this.close()
      return null
    }
  }

  close(): void {
    try {
      this.db?.close()
    } catch {
      /* already closed */
    }
    this.db = null
    this.stmt = null
  }
}

function openSqlite(path: string): Db {
  const mod = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule?.('node:sqlite') as
    | { DatabaseSync: new (p: string, o: { readOnly: boolean }) => Db }
    | undefined
  if (!mod) throw new Error('node:sqlite is not available')
  const { DatabaseSync } = mod
  return new DatabaseSync(path, { readOnly: true })
}
