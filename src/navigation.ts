// Navigation's place in voice chat. Navigation (src/nav/) is part of this plugin, off by default: the
// "Navigation (experimental)" setting (navEnabled) turns it on. A navigation turn the nav gate picks out
// (navgate.ts) runs here with a direct call, and its answer is spoken; the Voice panel's controls are given
// to it so "Orca, mute speech" runs them in-process. Nothing of navigation runs while the setting is off.
import type { OrcaWorkerApi } from 'orca/worker'
import { initNav, NAV_OFF, navGo, navSettingChanged, navSpoken, setNavEnabled, setVoiceControlRunner, type NavReply, type VoiceControl } from './nav/index.ts'
import { NAV_UNAVAILABLE, type NavAnswer } from './navgate'
import { migrateLegacyDecision, type LegacyDecision } from './nav/decision-servers.ts'

/** The setting that turns navigation on. */
export const NAV_SETTING = 'navEnabled'
/** Navigation needs host API 1.11 (tabs, Settings pages, palette commands, agent.respond). An older Orca keeps it off. */
export const NAV_MIN_HOST_MINOR = 11
/** What the nav key and the command-mode key answer while navigation is off. */
export const NAV_OFF_REPLY = `${NAV_OFF}: turn on Navigation (experimental) in Settings, Plugins, Voice chat`
/** What they answer on an Orca older than host API 1.11, where Navigation cannot run at all. */
export const NAV_NEEDS_NEWER_ORCA = `${NAV_OFF}: needs a newer Orca (host API 1.11)`
// How long a navigation turn may take before it's answered as unavailable.
const NAV_TIMEOUT_MS = 5000
// Settings the navigation map is built from: a change rebuilds it.
const MAP_SETTINGS = new Set(['retrievalSlots', 'cliPath', 'decisionServer', 'decisionServers'])
// Plugin storage: set once the single decision server settings have been moved into the list.
const DECISION_MIGRATED_KEY = 'decisionMigrated'

let orca: OrcaWorkerApi

async function navSetting(): Promise<boolean> {
  try {
    return (await orca.settings.get(NAV_SETTING)) === true
  } catch {
    return false
  }
}

/** Whether this Orca has the host API Navigation needs. Stock Orca before 1.11 does not: nothing of it runs there. */
export function navigationSupported(): boolean {
  return orca.api.major === 1 && orca.api.minor >= NAV_MIN_HOST_MINOR
}

/** The reply the nav keys give while navigation is off: why, when Orca is too old for it. */
export function navOffReply(): string {
  return navigationSupported() ? NAV_OFF_REPLY : NAV_NEEDS_NEWER_ORCA
}

/** Turns the setting off on an Orca that cannot run Navigation, so the Settings page does not show it on. */
async function keepOffWhenUnsupported(): Promise<void> {
  if (!(await navSetting())) return
  try {
    await orca.settings.set(NAV_SETTING, false)
  } catch (err) {
    orca.log(`navigation: could not turn the setting off: ${String(err)}`)
  }
}

/** Moves the old single decision server (decisionUrl, decisionProtocol, maxOptions, confirmBelow) into the list, once.
 *  The old settings stay as they were, so nothing is lost; they are read only here. */
async function migrateDecisionSettings(): Promise<void> {
  try {
    if (await orca.storage.get(DECISION_MIGRATED_KEY)) return
    const read = async (key: string): Promise<unknown> => orca.settings.get(key as never)
    const legacy: LegacyDecision = {
      url: String((await read('decisionUrl')) ?? ''),
      protocol: String((await read('decisionProtocol')) ?? 'openai-json'),
      options: Number(await read('maxOptions')),
      confirm: Number(await read('confirmBelow'))
    }
    const list = migrateLegacyDecision(legacy, String((await read('decisionServers')) ?? ''))
    if (list !== null) {
      await orca.settings.set('decisionServers', list)
      await orca.settings.set('decisionServer', legacy.url.trim())
      orca.log('navigation: moved the single decision server settings into Decision servers')
    }
    await orca.storage.set(DECISION_MIGRATED_KEY, true)
  } catch (err) {
    orca.log(`navigation: decision settings not moved: ${String(err)}`)
  }
}

/** Once, at activation: wires navigation in, and starts it only if the setting is on. */
export function startNavigation(api: OrcaWorkerApi, opts: { cliPath: () => Promise<string>; controls: Record<VoiceControl, () => Promise<string>> }): void {
  orca = api
  void migrateDecisionSettings()
  if (!navigationSupported()) {
    orca.log(`navigation: needs host API 1.11; this Orca has ${orca.api.major}.${orca.api.minor}, so it stays off`)
    void keepOffWhenUnsupported()
    return
  }
  initNav(api, { cliPath: opts.cliPath })
  setVoiceControlRunner((control) => opts.controls[control]())
  void navSetting().then((on) => setNavEnabled(on))
}

/** Whether navigation is on now: the setting (read fresh), and an Orca that can run it. */
export async function navigationOn(): Promise<boolean> {
  return navigationSupported() && (await navSetting())
}

/** A setting changed: Navigation itself, or one the map is built from. */
export function navigationSettingChanged(key: string): void {
  if (!navigationSupported()) {
    if (key === NAV_SETTING) void keepOffWhenUnsupported()
    return
  }
  if (key === NAV_SETTING) void navSetting().then((on) => setNavEnabled(on))
  else if (MAP_SETTINGS.has(key)) void navSettingChanged(key)
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms)
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** What voice says for a navigation reply, and whether it asks (a confirm keeps its pending question). */
export function answerOf(reply: NavReply): NavAnswer {
  const p = reply.pending
  return { outcome: reply.outcome, said: reply.said, ...(reply.outcome === 'confirm' && p ? { pending: p } : {}) }
}

/** Runs a navigation turn and returns what to say. A turn that takes too long is answered as unavailable. */
export async function requestNav(utterance: string): Promise<NavAnswer> {
  try {
    return answerOf(await withTimeout(navGo(utterance, { source: 'voice' }), NAV_TIMEOUT_MS))
  } catch (err) {
    orca.log(`nav failed: ${String(err)}`)
    return { outcome: 'error', said: NAV_UNAVAILABLE }
  }
}

/** The confirm question was spoken: its window for the yes starts now. */
export async function tellSpoken(id: string): Promise<void> {
  try {
    await navSpoken(id)
  } catch (err) {
    orca.log(`nav: the question's window not restarted: ${String(err)}`)
  }
}
