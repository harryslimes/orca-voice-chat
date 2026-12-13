// Orca's desktop profile database, read-only: chat tabs and top-level values the plugin API doesn't give
// (before host API 1.11). Private storage, not an API. Split out of snapshot.ts.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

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
