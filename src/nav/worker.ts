// voice-nav worker: keeps the navigation map current, asks the decision model, performs the move.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { loadCatalog, typingsCandidates, type Catalog } from './catalog.ts'
import { decide, navigate, type DecisionConfig } from './decide.ts'
import { buildMap, DEFAULT_OPTIONS, leaves, staleness, withAnswer, type NavAction, type NavMap, type NavNode } from './map.ts'
import { retriever, type Retriever } from './retrieve.ts'
import { BACK_ID, offerBack } from './history.ts'
import { recordUse, USAGE_KEY, type UsageStats } from './usage.ts'
import type { GoResult, MapSummary, NavReply } from './protocol.ts'
import { toReply } from './reply.ts'
import { openChatMode } from './open-chat.ts'
import { offerAppBack } from './backend.ts'
import { afterOpen, Blocked, initPerform, perform, saidByCommand } from './worker-perform.ts'
import { initReads, inverseFor, pendingAnswer, readScreen, readSidebar, readState, reverse, wireSeen, writeState } from './worker-reads.ts'
import { initHistory, loadHistory, noteNav, pollView, readAppHistory, readView, recordLocation, UI_POLL_MS, verifiedAlive, walkHistory } from './worker-history.ts'
import { cliRunner, orcaVersion, readSnapshot, type CliRunner } from './snapshot.ts'
import { CONFIRM_BELOW_DEFAULT, CONFIRM_MS, isOpen } from './confirm.ts'
import { riskOf } from './risk.ts'
import { planTurn, type TurnState } from './turn.ts'
import { isWalk, popUndo, record, sidebarUndo, topEntry, undoLabel } from './undo.ts'

const MAP_KEY = 'navmap'
const LAST_KEY = 'lastResult'

let orca: OrcaWorkerApi
let catalog: Catalog | null = null
let version = 'unknown'
let map: NavMap | null = null
let rebuilding: Promise<NavMap> | null = null
let run: CliRunner | undefined
/** The retrieval index of `map`, built on first use. */
let index: { map: NavMap; r: Retriever } | null = null
/** Uses recorded since the map was built: the map is rebuilt with fresh weights every USES_PER_REBUILD. */
let usesSinceBuild = 0
const USES_PER_REBUILD = 10

const pluginDir = (() => {
  try {
    return dirname(dirname(fileURLToPath(import.meta.url)))
  } catch {
    return ''
  }
})()

async function setting<T>(key: string, fallback: T): Promise<T> {
  try {
    const v = (await orca.settings.get(key)) as T | undefined
    return v === undefined || v === null || v === '' ? fallback : v
  } catch {
    return fallback
  }
}

function cliPath(configured: string): string {
  if (configured) return configured
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND
  const udp = process.env.ORCA_USER_DATA_PATH
  if (udp && existsSync(join(udp, 'linux-orca-cli-shim', 'orca'))) return join(udp, 'linux-orca-cli-shim', 'orca')
  // Not plain `orca`: on Linux that is often GNOME's screen reader.
  return 'orca-ide'
}

/** The API key: the plugin secret, else an environment variable, else a KEY=value line in a file. */
async function apiKey(): Promise<string | undefined> {
  try {
    const s = await orca.secrets.get('apiKey')
    if (s) return s
  } catch {
    /* no secrets store */
  }
  const name = await setting('apiKeyName', 'LITELLM_MASTER_KEY')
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

async function decisionConfig(): Promise<DecisionConfig> {
  let extraBody: Record<string, unknown> | undefined
  try {
    const raw = await setting('decisionExtraBody', '')
    extraBody = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined
  } catch {
    orca.log('decisionExtraBody is not JSON; ignored')
  }
  return {
    protocol: await setting<'openai-json' | 'jev'>('decisionProtocol', 'openai-json'),
    url: await setting('decisionUrl', 'http://localhost:4000/v1'),
    model: await setting('decisionModel', 'deepseek-v4-flash'),
    apiKey: await apiKey(),
    timeoutMs: await setting('decisionTimeoutMs', 20000),
    extraBody
  }
}

function summary(m: NavMap, rebuiltBecause?: string): MapSummary {
  return { orcaVersion: m.orcaVersion, hostApi: m.hostApi, builtAt: m.builtAt, nodes: Object.keys(m.nodes).length, actions: leaves(m).length, rebuiltBecause, dirty: m.dirty }
}

async function rebuild(reason: string): Promise<NavMap> {
  rebuilding ??= (async () => {
    try {
      catalog = loadCatalog(typingsCandidates(process.env, process.execPath, pluginDir)) ?? catalog
      if (!catalog) throw new Error("can't find Orca's plugin typings to generate the map from")
      const snap = await readSnapshot(orca, version, (m) => orca.log(m), run)
      const slots = await setting('retrievalSlots', -1)
      const next = buildMap(snap, catalog, {
        maxOptions: await setting('maxOptions', DEFAULT_OPTIONS),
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
async function current(): Promise<{ map: NavMap; rebuiltBecause?: string }> {
  if (!map) map = (await orca.storage.get(MAP_KEY)) as NavMap | null
  const cat = catalog ?? loadCatalog(typingsCandidates(process.env, process.execPath, pluginDir))
  catalog = cat
  const why = staleness(map, { orcaVersion: version, catalogHash: cat?.hash ?? '' })
  if (!why && map) return { map }
  return { map: await rebuild(why ?? 'no map'), rebuiltBecause: why ?? undefined }
}

/** Usage statistics: one more trip to `id`. Every few trips, the next request rebuilds the map with the new weights. */
async function noteUse(id: string): Promise<void> {
  try {
    const stats = recordUse((await orca.storage.get(USAGE_KEY)) as UsageStats | null, id)
    await orca.storage.set(USAGE_KEY, stats as unknown as Parameters<typeof orca.storage.set>[1])
    if (++usesSinceBuild >= USES_PER_REBUILD) await markDirty('usage changed')
  } catch (err) {
    orca.log(`usage not recorded: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** After live state changes, the map is rebuilt in the background, so a turn finds it ready. */
const REBUILD_AFTER_MS = 300
let rebuildTimer: ReturnType<typeof setTimeout> | null = null

async function markDirty(reason: string): Promise<void> {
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


async function go(utterance: string, dryRun = false, source = ''): Promise<GoResult> {
  const t0 = Date.now()
  const marks: string[] = []
  const mark = (what: string) => marks.push(`${what} ${Date.now() - t0}`)
  // Everything the decision needs, read at once: each is a host call or two.
  const answerP = pendingAnswer().finally(() => mark('prompt'))
  const stateP = readState().finally(() => mark('state'))
  const screenP = readScreen().finally(() => mark('screen'))
  const [cfg, beam, confirmBelow, sayLanding, openChat, h, { map: base }, screen, appH] = await Promise.all([
    decisionConfig(),
    setting('beamBelow', 0),
    setting('confirmBelow', CONFIRM_BELOW_DEFAULT),
    setting('sayLanding', true),
    setting('openWithoutChat', 'open'),
    loadHistory(),
    current().finally(() => mark('map')),
    screenP,
    readAppHistory()
  ])
  if (index?.map !== base) index = { map: base, r: retriever(base) }
  const [alive, answer, state] = await Promise.all([appH ? null : verifiedAlive(base, h).finally(() => mark('history')), answerP, stateP])
  // Go back: the app's previous entry when the host has its history, else the stack's (history.ts).
  const withBack = appH ? offerAppBack(base, appH) : offerBack(base, h, Date.now(), alive ?? undefined)
  const m = answer ? withAnswer(withBack, answer.chat, answer.orcaSessionId, answer.prompt) : withBack
  const now = Date.now()
  // "Say where I landed" off: a place move says nothing (reply.ts).
  const quiet = !sayLanding
  const said = stripVoiceNote(utterance)
  const plan = await planTurn({
    map: m,
    answer: answer ? { title: answer.prompt.title, chat: answer.chat } : undefined,
    utterance: said,
    now,
    state,
    cfg,
    ask: (req) => decide(cfg, req),
    retriever: m.budget && m.budget.retrievalSlots > 0 ? index.r : undefined,
    beamBelow: beam > 0 ? beam : undefined,
    screen,
    seen: wireSeen,
    hostHas: (m) => orca.host.has(m as never),
    confirmBelow,
    dryRun,
    clock: () => Date.now()
  })
  mark('plan')
  let next: TurnState = plan.state
  let result: GoResult

  if (plan.kind === 'none') {
    result = { ...plan.outcome, utterance, dryRun }
  } else if (plan.kind === 'cancel') {
    result = { steps: [], totalMs: 0, result: 'none', utterance, dryRun, cancelled: true }
  } else if (plan.kind === 'confirm') {
    // Asked, not done: the reply reads the question back, and the next turn answers it.
    const p = plan.pending
    const node = m.nodes[p.nodeId]
    result = {
      ...plan.outcome,
      utterance,
      label: node?.label,
      dryRun,
      doneKind: node?.action ? doneKindOf(node.action) : 'place',
      ask: { id: p.id, question: p.question, expiresInMs: CONFIRM_MS }
    }
  } else if (plan.kind === 'say') {
    // Nothing to do, and the reason said ("I can't do that by voice yet": host-actions.ts).
    result = { steps: [], totalMs: 0, result: 'none', utterance, dryRun, spoken: plan.text }
  } else if (plan.kind === 'choose') {
    // Several places answer to the words: the question, and the names to choose from (shortcut.ts).
    result = { steps: [], totalMs: 0, result: 'none', utterance, dryRun, choose: { question: plan.question, choices: plan.choices } }
  } else if (plan.kind === 'history') {
    // Go back or forward by the words: no model, and nothing is pushed (history.ts).
    result = { steps: [], totalMs: 0, result: 'action', utterance, dryRun, doneKind: 'place', quiet, label: plan.cmd.dir === 'back' ? 'the place before' : 'the place after' }
    if (!plan.dry) {
      try {
        const w = await walkHistory(base, plan.cmd)
        if (!w) {
          result.result = 'none'
          result.spoken = plan.cmd.dir === 'back' ? 'Nothing to go back to' : 'Nothing to go forward to'
        } else {
          result.performed = w.performed
          result.label = w.label
        }
      } catch (err) {
        if (err instanceof Blocked) result.blocked = err.message
        else {
          result.result = 'error'
          result.error = `navigation failed: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
  } else if (plan.kind === 'here') {
    // The place asked for is on screen: nothing moves (here.ts).
    result = { ...plan.outcome, utterance, label: plan.node.label, dryRun, doneKind: doneKindOf(plan.node.action!), alreadyThere: true, quiet }
  } else {
    const node = plan.node
    const action = node.action!
    result = {
      ...plan.outcome,
      utterance,
      label: node.label,
      dryRun,
      doneKind: doneKindOf(action),
      quiet
    }
    if (plan.confirmed) result.spoken = plan.confirmed.done
    if (plan.dry) {
      // A dry run says what it would do and changes nothing.
    } else if (node.id === BACK_ID) {
      // The model picked Go back (its option at the root): the same walk as a plain "go back".
      try {
        const back = await walkHistory(base, { dir: 'back', steps: 1 })
        if (!back) {
          result.result = 'none'
          result.spoken = 'Nothing to go back to'
        } else {
          result.performed = back.performed
          result.label = back.label
          // A confirmed Go back: say the place, not the option's "Go back to: ..." label.
          if (plan.confirmed) result.spoken = `Now in ${back.label}`
        }
      } catch (err) {
        if (err instanceof Blocked) result.blocked = err.message
        else {
          result.result = 'error'
          result.error = `navigation failed: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    } else if (action.type === 'undo') {
      const top = topEntry(state.journal)
      if (!top) {
        result.result = 'error'
        result.error = 'nothing to undo'
      } else {
        try {
          const cmds = await reverse(top)
          next = { ...next, journal: popUndo(next.journal, now) }
          result.undone = { what: top.what, walked: isWalk(state.journal, now) }
          result.spoken = cmds.length ? `Undone: ${top.what}` : `Already as it was: ${top.what}`
          result.label = undoLabel(top)
        } catch (err) {
          result.result = 'error'
          result.error = `undo failed: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    } else {
      // Undoable: its inverse is recorded before the command runs.
      const inv = riskOf(action).risk === 'undoable' ? await inverseFor(node, action) : null
      try {
        result.performed = await perform(action, said)
      } catch (err) {
        if (err instanceof Blocked) result.blocked = err.message
        else {
          result.result = 'error'
          result.error = `navigation failed: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      if (result.performed && (action.type === 'commands.execute' || action.type === 'host.call') && saidByCommand()) result.spoken = saidByCommand()!
      if (result.performed && action.type === 'agent.launch') result.spoken = `Started a new chat in ${node.label.replace(/^New chat in /, '')}`
      if (result.performed) {
        await noteUse(node.id)
        await noteNav(node)
        if (inv) {
          // A sidebar that was already as the command leaves it is no change: nothing to undo.
          const changed = !inv.prior || sidebarUndo(inv.prior, (await readSidebar()) ?? inv.prior).length > 0
          if (changed) next = { ...next, journal: record(next.journal, { id: `u${now}`, what: inv.what, at: now, inverse: inv.inverse }) }
        }
        // A workspace with no chat: just open it (the default), or offer / start a chat (afterOpen).
        if (action.type === 'workspace.open' && !action.elsewhere) {
          const offer = await afterOpen(action.workspaceId, node.label, openChatMode(openChat), now).catch((err) => {
            orca.log(`open without chat: ${err instanceof Error ? err.message : String(err)}`)
            return null
          })
          if (offer) {
            result.spoken = offer.spoken
            if (offer.pending) next = { ...next, pending: offer.pending }
          }
        }
      }
      if (node.action?.type === 'chat.open' && result.performed && !orca.host.has('agent.open')) result.note = "Opened its workspace. Orca doesn't let plugins bring a chat tab to the front, so pick the chat tab there."
    }
    if (!result.performed && !result.blocked && (node.action?.type === 'workspace.open' || node.action?.type === 'chat.open') && node.action.elsewhere) {
      result.blocked = `It's on the ${node.action.server ?? 'other'} server, not the one on screen.`
    }
  }

  mark('act')
  if (!dryRun) await writeState(next).catch((err) => orca.log(`state not saved: ${String(err)}`))
  mark('saved')
  // Orca passes only JSON back to panels: no undefined fields (a "none" has no label or node).
  const clean = JSON.parse(JSON.stringify(result)) as GoResult
  const what = result.ask ? `ask "${result.ask.question}"` : result.cancelled ? 'cancelled' : result.choose ? 'choose' : `${result.result} ${plan.kind === 'act' ? plan.node.id : plan.kind}`
  orca.log(`go "${utterance}"${source ? ` (${source})` : ''} -> ${what} in ${result.steps.length} steps, ${Math.round(result.totalMs)} ms${result.error ? `: ${result.error}` : ''} (ms since asked: ${marks.join(', ')})`)
  await orca.storage.set(LAST_KEY, clean as unknown as Parameters<typeof orca.storage.set>[1]).catch(() => undefined)
  orca.panels.post('nav.result', clean)
  return clean
}

/** Plain JSON only: the host refuses the undefined fields a value may carry. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

/** 'place': the person is now somewhere (a workspace, chat, project); 'action': something was done. */
const doneKindOf = (a: NavAction): 'place' | 'action' =>
  ['workspace.open', 'chat.open', 'tabs.activate', 'project.open', 'settings.open'].includes(a.type) || (a.type === 'commands.run' && a.action === 'app.settings') ? 'place' : 'action'

export { toReply }

// "go to", "open", "switch to", "show me", "take me to", "jump to", optionally after "orca" and the
// voice-chat plugin's bracketed voice note. Kept narrow: anything else is a message to the agent.
const NAV_TRIGGER = /^\s*(?:\[[^\]]*\]\s*)?(?:(?:hey|ok|okay|um+|uh+|so)[,.]?\s+)*(?:orca[,.]?\s+)?(?:(?:can you|could you|please)\s+)?(?:go to|open|switch to|show me|take me to|jump to|navigate to|bring up)\b/i

export function stripVoiceNote(prompt: string): string {
  return prompt.replace(/^\s*\[Voice mode:[^\]]*\]\s*/i, '')
}

export default async function activate(api: OrcaWorkerApi): Promise<void> {
  orca = api
  initReads(api)
  initPerform(api, { run: () => run })
  initHistory(api, { map: () => map, perform: (a) => perform(a) })
  const cli = cliPath(await setting('cliPath', ''))
  run = cliRunner(cli)
  version = await orcaVersion(cli)
  orca.log(`voice-nav: Orca ${version} (CLI ${cli}), host API ${orca.api.major}.${orca.api.minor}, execPath ${process.execPath}`)

  orca.commands.register('voice-nav.rebuild', async () => {
    const m = await rebuild('asked')
    return `Navigation map rebuilt: ${leaves(m).length} places and actions`
  })
  // Called by voice-chat (commands.execute, callableByPlugins) and by hand: { utterance, source?, dryRun? }.
  orca.commands.register('voice-nav.go', async (args) => {
    const a = (typeof args === 'string' ? { utterance: args } : args ?? {}) as { utterance?: unknown; source?: unknown; dryRun?: unknown }
    const utterance = typeof a.utterance === 'string' ? a.utterance.trim() : ''
    if (!utterance) return { outcome: 'error', said: 'Say where to go', steps: 0, ms: 0 } as NavReply
    return toReply(await go(utterance, a.dryRun === true, typeof a.source === 'string' ? a.source : 'command'))
  })

  // Called by voice-chat once a confirm question has been spoken: { id }. The window for the yes
  // (CONFIRM_MS) starts then, not when the question was decided, which was before it was said.
  orca.commands.register('voice-nav.spoken', async (args) => {
    const id = typeof (args as { id?: unknown } | null)?.id === 'string' ? (args as { id: string }).id : ''
    const state = await readState()
    const p = state.pending
    if (!p || p.id !== id || !isOpen(p, Date.now())) return { open: false }
    await writeState({ ...state, pending: { ...p, expiresAt: Date.now() + CONFIRM_MS } })
    return { open: true, expiresInMs: CONFIRM_MS }
  })

  orca.panels.handle('nav.summary', async () => {
    const { map: m, rebuiltBecause } = await current()
    return plain(summary(m, rebuiltBecause))
  })
  orca.panels.handle('nav.rebuild', async () => summary(await rebuild('asked'), 'asked'))
  orca.panels.handle('nav.map', async () => plain((await current()).map))
  orca.panels.handle('nav.history', async () => plain(await loadHistory()))
  orca.panels.handle('nav.inputs', async () => {
    await current()
    const snapshot = await readSnapshot(orca, version, (m) => orca.log(m), run)
    return plain({ snapshot, catalog: catalog! })
  })
  orca.panels.handle('nav.perform', async ({ nodeId }) => {
    const node = (await current()).map.nodes[nodeId]
    if (!node?.action) throw Object.assign(new Error(`no action node ${nodeId}`), { code: 'invalid_params' })
    const performed = await perform(node.action)
    await noteUse(node.id)
    return { performed }
  })
  orca.panels.handle('nav.configure', async (input) => {
    for (const [k, v] of Object.entries(input)) await orca.settings.set(k, v)
    if ('cliPath' in input) {
      const cli = cliPath(String(input.cliPath))
      run = cliRunner(cli)
      version = await orcaVersion(cli)
    }
    await markDirty('settings changed')
    return { ok: true as const }
  })
  orca.panels.handle('nav.debug', async () => ({
    env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('ORCA') && !/TOKEN|SECRET|KEY|PAIRING/.test(k)).map(([k, v]) => [k, String(v)])),
    execPath: process.execPath
  }))
  // Diagnostic: the view in front and the Settings page, as the history reads them.
  orca.panels.handle('nav.ui', async () => plain((await readView()) ?? { view: 'unknown', settingsPage: null }))
  orca.panels.handle('nav.go', async ({ utterance, dryRun }) => toReply(await go(utterance, dryRun, 'request')))

  // Live names go stale when workspaces come and go or focus moves; the next request rebuilds.
  orca.events.on('workspace.created', () => markDirty('workspace created'))
  orca.events.on('workspace.removed', () => markDirty('workspace removed'))
  orca.events.on('workspace.changed', () => {
    void markDirty('focus or terminals changed')
    void recordLocation()
  })
  // A tab opened, closed or moved changes the focused workspace's leaves (host API 1.11).
  orca.events.on('tab.changed', () => {
    void markDirty('tabs changed')
    void recordLocation()
  })

  // Voice hook: a spoken "go to ..." that the voice-chat plugin sends to the chat is navigated
  // here as well. Hooks must answer within 2 s and the decision model may take longer, so the
  // prompt is let through at once with a note, and navigation runs alongside.
  orca.hooks.on('agent.prompt.before', async (event, next) => {
    if (!(await setting('interceptVoice', false))) return next(event)
    const said = stripVoiceNote(event.prompt)
    orca.log(`hook agent.prompt.before (${event.inputKind}): ${said.slice(0, 80)}`)
    if (!NAV_TRIGGER.test(said)) return next(event)
    void go(said, false, 'voice-chat hook').then((r) => {
      if (r.result !== 'action' || r.ask) void orca.host.call('notifications.show', { title: 'Voice nav', body: toReply(r).said }).catch(() => undefined)
    })
    return next({ ...event, prompt: `${event.prompt}\n\n[voice-nav: the Orca app is being navigated for this request by a plugin. Do not navigate yourself; reply with a few words at most.]` })
  })

  // Where the person starts is the first place to go back from.
  void recordLocation()
  setInterval(() => void pollView().catch(() => undefined), UI_POLL_MS)
  void pendingAnswer()
  void current().then(({ rebuiltBecause }) => rebuiltBecause && orca.log(`map: ${rebuiltBecause}`)).catch((err) => orca.log(`map: ${String(err)}`))
}
