// Go back and go forward through Orca's app history (navigation.back / navigation.forward, backend.ts),
// with one log line per walk: the history before, the entry chosen, what the host did, and where the
// person is after. The worker passes the host calls in, so this is testable offline (eval/test-test4.ts).
import { APP_HISTORY, type AppEntry, type AppHistory, type AppWalk } from './backend.ts'
import type { HistoryCommand } from './steps.ts'

/** How long a walk waits for the entry's workspace to come to the front before saying it did not. */
export const SETTLE_MS = 1500

export type HostCall = (method: string, params?: unknown) => Promise<unknown>

export type AppWalkDeps = {
  call: HostCall
  /** The workspace in front now (workspace.readContext), to check the walk landed where it said. */
  focused: () => Promise<string | null>
  /** A history entry's name as direct navigation says it ("OpenResearcher (main)", not "main"). */
  labelOf: (e: AppEntry) => string
  log: (line: string) => void
}

/** "[0 Alpha (main)] [*1 OpenResearcher (main)] [2 Tasks]": the entries, `*` on the current one, `~` on gone ones. */
export function historyText(h: AppHistory | null, labelOf: (e: AppEntry) => string = (e) => e.label): string {
  if (!h) return 'unreadable'
  const rows = h.entries.map((e, i) => `[${i === h.index ? '*' : ''}${i}${e.available ? '' : '~'} ${labelOf(e) || e.workspaceId || e.page || '?'}]`)
  return `${rows.join(' ') || 'empty'} back=${h.canGoBack} fwd=${h.canGoForward}`
}

/** The index the host should land on: `steps` available entries that way, or the farthest short of it. */
export function expectedIndex(h: AppHistory, cmd: HistoryCommand): number | null {
  const d = cmd.dir === 'back' ? -1 : 1
  let at: number | null = null
  let moved = 0
  for (let i = h.index + d; i >= 0 && i < h.entries.length && moved < cmd.steps; i += d) {
    if (h.entries[i]?.available) {
      at = i
      moved += 1
    }
  }
  return at
}

/**
 * Walks the app history `cmd.steps` places. Null when there is nothing that way. The label is the
 * entry in front after the walk, named as direct navigation names it.
 */
export async function walkApp(deps: AppWalkDeps, cmd: HistoryCommand): Promise<{ performed: string; label: string } | null> {
  const method = cmd.dir === 'back' ? APP_HISTORY.back : APP_HISTORY.forward
  const before = ((await deps.call(APP_HISTORY.history).catch(() => null)) as AppHistory | null) ?? null
  const want = before ? expectedIndex(before, cmd) : null
  let r: AppWalk
  try {
    r = (await deps.call(method, { steps: cmd.steps })) as AppWalk
  } catch (err) {
    deps.log(`${cmd.dir} ${cmd.steps}: history ${historyText(before, deps.labelOf)}; chose ${want ?? 'none'}; ${method} failed: ${err instanceof Error ? err.message : String(err)}`)
    throw err
  }
  const after = r.history
  const entry = r.moved ? after.entries[after.index] : undefined
  const t0 = Date.now()
  let ws = await deps.focused().catch(() => null)
  // The host moves the index at once and activates the workspace after: wait a little for it to be in front.
  while (entry?.kind === 'workspace' && ws !== entry.workspaceId && Date.now() - t0 < SETTLE_MS) {
    await new Promise((r) => setTimeout(r, 50))
    ws = await deps.focused().catch(() => null)
  }
  const landed = !entry ? 'nothing' : entry.kind !== 'workspace' ? `page ${entry.page}` : entry.workspaceId === ws ? `in front after ${Date.now() - t0} ms` : `NOT IN FRONT after ${Date.now() - t0} ms: ${ws ?? 'none'} is`
  deps.log(
    `${cmd.dir} ${cmd.steps}: history ${historyText(before, deps.labelOf)}; chose ${want ?? (cmd.dir === 'back' && before?.canGoBack ? 'closing Settings' : 'none')}; ${method} moved ${r.moved} to ${after.index}${want !== null && r.moved && after.index !== want ? ' (NOT the chosen one)' : ''}; ${landed}`
  )
  if (!r.moved) return null
  return { performed: `${method} moved ${r.moved}`, label: entry ? deps.labelOf(entry) : 'the previous place' }
}
