// Usage statistics: how often each map node was the place a command went to. Kept in plugin
// storage (key `navusage`), keyed by the map's stable node ids, so they survive rebuilds. Counts
// decay with a half-life, so last month's project fades as this week's takes over.
import type { Snapshot } from './map.ts'

export const USAGE_KEY = 'navusage'
export const HALF_LIFE_MS = 14 * 24 * 3600 * 1000

export type UsageStats = {
  v: 1
  /** Per node id: decayed count `n` as of time `t` (ms). */
  counts: Record<string, { n: number; t: number }>
}

export const emptyUsage = (): UsageStats => ({ v: 1, counts: {} })

const decay = (n: number, from: number, to: number): number => n * Math.pow(0.5, Math.max(0, to - from) / HALF_LIFE_MS)

/** One successful navigation to `id`. Returns a new object; prunes counts that decayed to noise. */
export function recordUse(stats: UsageStats | null, id: string, now = Date.now()): UsageStats {
  const counts: UsageStats['counts'] = {}
  for (const [k, c] of Object.entries(stats?.counts ?? {})) {
    const n = decay(c.n, c.t, now)
    if (n >= 0.01) counts[k] = { n, t: now }
  }
  counts[id] = { n: (counts[id]?.n ?? 0) + 1, t: now }
  return { v: 1, counts }
}

/** Prior weights for a cold start, before any use is recorded. */
export const PRIOR = { base: 0.05, command: 0.2, recent: 0.5, recentHalfLifeMs: 7 * 24 * 3600 * 1000 }

/**
 * How likely each leaf is to be the next target: a small prior for everything (so rarely used
 * things still cost something to bury), more for built-in commands and recently active
 * workspaces (Orca's own lastActivityAt), plus the decayed usage count.
 */
export function leafWeights(leafIds: string[], snap: Snapshot, usage: UsageStats | null, now: number): Map<string, number> {
  const activity = new Map(snap.workspaces.map((w) => [`ws:${w.id}`, w.lastActivityAt ?? 0]))
  const w = new Map<string, number>()
  for (const id of leafIds) {
    let x = PRIOR.base
    if (id.startsWith('cmd:')) x += PRIOR.command
    const at = activity.get(id)
    if (at) x += PRIOR.recent * Math.pow(0.5, Math.max(0, now - at) / PRIOR.recentHalfLifeMs)
    const c = usage?.counts[id]
    if (c) x += decay(c.n, c.t, now)
    w.set(id, x)
  }
  return w
}
