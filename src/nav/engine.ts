// Navigation's state in the worker: the navigation map (built from Orca's typings and live reads, kept in
// plugin storage), its retrieval index, usage, and the decision server's settings. Rebuilt in the
// background after live changes. Nothing here runs while the Navigation setting is off (index.ts).
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { loadCatalog, typingsCandidates, type Catalog } from './catalog.ts'
import type { DecisionConfig } from './decide.ts'
import { buildMap, DEFAULT_OPTIONS, leaves, staleness, type NavMap } from './map.ts'
import { retriever, type Retriever } from './retrieve.ts'
import { recordUse, USAGE_KEY, type UsageStats } from './usage.ts'
import type { MapSummary } from './protocol.ts'
import { pendingAnswer } from './worker-reads.ts'
import { cliRunner, orcaVersion, readSnapshot, type CliRunner } from './snapshot.ts'
import { activeDecisionServer, parseDecisionServers, SEED_DECISION_SERVERS, type DecisionServer } from './decision-servers.ts'

const MAP_KEY = 'navmap'
/** Uses recorded since the map was built: the map is rebuilt with fresh weights every USES_PER_REBUILD. */
const USES_PER_REBUILD = 10
/** After live state changes, the map is rebuilt in the background, so a turn finds it ready. */
const REBUILD_AFTER_MS = 300

let orca: OrcaWorkerApi
let catalog: Catalog | null = null
let version = 'unknown'
let map: NavMap | null = null
let rebuilding: Promise<NavMap> | null = null
let run: CliRunner | undefined
/** The retrieval index of `map`, built on first use. */
let index: { map: NavMap; r: Retriever } | null = null
let usesSinceBuild = 0
let rebuildTimer: ReturnType<typeof setTimeout> | null = null

/** The plugin's folder (the nearest one up with orca-plugin.json): `orca plugin dev load` writes Orca's typings there. */
const pluginDir = (() => {
  try {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let i = 0; i < 4 && !existsSync(join(dir, 'orca-plugin.json')); i++) dir = dirname(dir)
    return existsSync(join(dir, 'orca-plugin.json')) ? dir : ''
  } catch {
    return ''
  }
})()

export function initEngine(api: OrcaWorkerApi): void {
  orca = api
}

/** The map in memory (history and labels read it), or null before the first build. */
export const currentMap = (): NavMap | null => map
/** The CLI, for paired servers' workspaces (snapshot.ts) and opening one (worker-perform.ts). */
export const cliRun = (): CliRunner | undefined => run
export const orcaVersionSeen = (): string => version
export const catalogSeen = (): Catalog | null => catalog

/** Points the map's reads at the Orca CLI and learns Orca's version from it. */
export async function useCli(cli: string): Promise<void> {
  run = cliRunner(cli)
  version = await orcaVersion(cli)
  orca.log(`navigation: Orca ${version} (CLI ${cli}), host API ${orca.api.major}.${orca.api.minor}`)
}

export async function setting<T>(key: string, fallback: T): Promise<T> {
  try {
    const v = (await orca.settings.get(key)) as T | undefined
    return v === undefined || v === null || v === '' ? fallback : v
  } catch {
    return fallback
  }
}

/** The decision server in use (its line in `decisionServers`, by the URL in `decisionServer`) and the model picked for it. */
export async function activeDecision(): Promise<{ server: DecisionServer | null; model: string }> {
  const list = parseDecisionServers(await setting('decisionServers', SEED_DECISION_SERVERS))
  return { server: activeDecisionServer(await setting('decisionServer', ''), list), model: await setting('decisionModel', '') }
}

/** The API key: the plugin secret, else an environment variable, else a KEY=value line in a file. `key` names the
 *  variable for one decision server (its `key=` field); empty uses `apiKeyName`. */
async function apiKey(key = ''): Promise<string | undefined> {
  try {
    const s = await orca.secrets.get('apiKey')
    if (s) return s
  } catch {
    /* no secrets store */
  }
  const name = key || (await setting('apiKeyName', 'LITELLM_MASTER_KEY'))
  if (process.env[name]) return process.env[name]
  const file = await setting('apiKeyFile', '')
  if (!file) return undefined
  try {
    const line = readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${name}=`))
    return line?.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') || undefined
  } catch {
    return undefined
  }
}

/** The model ids a decision server lists (its OpenAI-style /models), or an error text for the panel. */
export async function decisionModels(url: string, key?: string): Promise<{ models: string[]; error?: string }> {
  const headers: Record<string, string> = {}
  const token = await apiKey(key ?? '')
  if (token) headers.authorization = `Bearer ${token}`
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/models`, { headers, signal: AbortSignal.timeout(8000) })
    if (!res.ok) return { models: [], error: `${res.status} ${res.statusText}`.trim() }
    const body = (await res.json()) as { data?: { id?: unknown }[] }
    const models = (body.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string')
    return { models }
  } catch (err) {
    return { models: [], error: err instanceof Error ? err.message : String(err) }
  }
}

/** The first model each decision server lists, once it has been looked up. */
const firstModel = new Map<string, string>()

export async function decisionConfig(): Promise<DecisionConfig> {
  let extraBody: Record<string, unknown> | undefined
  try {
    const raw = await setting('decisionExtraBody', '')
    extraBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined
  } catch {
    orca.log('decisionExtraBody is not JSON; ignored')
  }
  const { server, model } = await activeDecision()
  if (!server) orca.log('navigation: no decision server is listed (Settings: Navigation: decision servers)')
  // No model picked: the server's first one, as its /models lists it (looked up once per server).
  let picked = model
  if (!picked && server) {
    if (!firstModel.has(server.url)) {
      const first = (await decisionModels(server.url, server.key)).models[0]
      if (first) firstModel.set(server.url, first)
    }
    picked = firstModel.get(server.url) ?? ''
  }
  return {
    protocol: server?.protocol ?? 'openai-json',
    url: server?.url ?? '',
    model: picked,
    apiKey: await apiKey(server?.key ?? ''),
    timeoutMs: await setting('decisionTimeoutMs', 20000),
    extraBody
  }
}

export function summary(m: NavMap, rebuiltBecause?: string): MapSummary {
  return { orcaVersion: m.orcaVersion, hostApi: m.hostApi, builtAt: m.builtAt, nodes: Object.keys(m.nodes).length, actions: leaves(m).length, rebuiltBecause, dirty: m.dirty }
}

const findCatalog = (): Catalog | null => loadCatalog(typingsCandidates(process.env, process.execPath, pluginDir))

export async function rebuild(reason: string): Promise<NavMap> {
  rebuilding ??= (async () => {
    try {
      catalog = findCatalog() ?? catalog
      if (!catalog) throw new Error("can't find Orca's plugin typings to generate the map from")
      const snap = await readSnapshot(orca, version, (m) => orca.log(m), run)
      const slots = await setting('retrievalSlots', -1)
      // The options and the menu style belong to the decision server in use (decision-servers.ts).
      const { server } = await activeDecision()
      const next = buildMap(snap, catalog, {
        strategy: server?.menu === 'flat' ? 'flat' : 'budget',
        maxOptions: server?.options ?? DEFAULT_OPTIONS,
        retrievalSlots: slots < 0 ? undefined : slots,
        usage: ((await orca.storage.get(USAGE_KEY).catch(() => null)) as UsageStats | null) ?? null
      })
      usesSinceBuild = 0
      // Plain JSON only: the host rejects the undefined fields a node may carry.
      await orca.storage.set(MAP_KEY, JSON.parse(JSON.stringify(next)) as Parameters<typeof orca.storage.set>[1])
      orca.log(`map rebuilt (${reason}): ${Object.keys(next.nodes).length} nodes, ${leaves(next).length} actions, typings ${catalog.source}`)
      map = next
      return next
    } finally {
      rebuilding = null
    }
  })()
  return rebuilding
}

/** The map to use now: the stored one unless Orca changed or live state moved on. */
export async function current(): Promise<{ map: NavMap; rebuiltBecause?: string }> {
  if (!map) map = (await orca.storage.get(MAP_KEY)) as NavMap | null
  catalog ??= findCatalog()
  // The menu style belongs to the decision server in use: a map built for the other style is stale.
  const { server } = await activeDecision()
  const why = staleness(map, { orcaVersion: version, catalogHash: catalog?.hash ?? '', style: server?.menu === 'flat' ? 'flat' : 'nested' })
  if (!why && map) return { map }
  return { map: await rebuild(why ?? 'no map'), rebuiltBecause: why ?? undefined }
}

/** The retrieval index of `m`, built once per map. */
export function retrieverFor(m: NavMap): Retriever {
  if (index?.map !== m) index = { map: m, r: retriever(m) }
  return index.r
}

/** Usage statistics: one more trip to `id`. Every few trips, the next request rebuilds the map with the new weights. */
export async function noteUse(id: string): Promise<void> {
  try {
    const stats = recordUse((await orca.storage.get(USAGE_KEY)) as UsageStats | null, id)
    await orca.storage.set(USAGE_KEY, stats as unknown as Parameters<typeof orca.storage.set>[1])
    if (++usesSinceBuild >= USES_PER_REBUILD) markDirty('usage changed')
  } catch (err) {
    orca.log(`usage not recorded: ${err instanceof Error ? err.message : String(err)}`)
  }
}

export function markDirty(reason: string): void {
  if (!map) return
  map.dirty = true
  map.dirtyReason = reason
  if (rebuildTimer) clearTimeout(rebuildTimer)
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null
    // Also learn now whether the focused chat answers agent.pendingPrompt, so a turn need not wait to find out.
    void pendingAnswer()
    if (!map?.dirty) return
    // A rebuild already running read the state before this change: rebuild again once it is done.
    void (rebuilding ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => (map?.dirty ? rebuild(map.dirtyReason ?? reason) : undefined))
      .catch((err) => orca.log(`map: ${String(err)}`))
  }, REBUILD_AFTER_MS)
}

/** Navigation turned off: a pending background rebuild is dropped. The stored map stays for next time. */
export function stopEngine(): void {
  if (rebuildTimer) clearTimeout(rebuildTimer)
  rebuildTimer = null
}
