// Navigation's place in voice chat. Navigation (src/nav/) is part of this plugin, off by default: the
// "Navigation (experimental)" setting (navEnabled) turns it on. A navigation turn the nav gate picks out
// (navgate.ts) runs here with a direct call, and its answer is spoken; the Voice panel's controls are given
// to it so "Orca, mute speech" runs them in-process. Nothing of navigation runs while the setting is off.
import type { OrcaWorkerApi } from 'orca/worker'
import { initNav, NAV_OFF, navGo, navSettingChanged, navSpoken, setNavEnabled, setVoiceControlRunner, type NavReply, type VoiceControl } from './nav/index.ts'
import { NAV_UNAVAILABLE, type NavAnswer } from './navgate'

/** The setting that turns navigation on. */
export const NAV_SETTING = 'navEnabled'
/** What the nav key and the command-mode key answer while navigation is off. */
export const NAV_OFF_REPLY = `${NAV_OFF}: turn on Navigation (experimental) in Settings, Plugins, Voice chat`
// How long a navigation turn may take before it's answered as unavailable.
const NAV_TIMEOUT_MS = 5000
// Settings the navigation map is built from: a change rebuilds it.
const MAP_SETTINGS = new Set(['maxOptions', 'retrievalSlots', 'menuStyle', 'cliPath'])

let orca: OrcaWorkerApi

async function navSetting(): Promise<boolean> {
  try {
    return (await orca.settings.get(NAV_SETTING)) === true
  } catch {
    return false
  }
}

/** Once, at activation: wires navigation in, and starts it only if the setting is on. */
export function startNavigation(api: OrcaWorkerApi, opts: { cliPath: () => Promise<string>; controls: Record<VoiceControl, () => Promise<string>> }): void {
  orca = api
  initNav(api, { cliPath: opts.cliPath })
  setVoiceControlRunner((control) => opts.controls[control]())
  void navSetting().then((on) => setNavEnabled(on))
}

/** Whether navigation is on now (the setting, read fresh). */
export const navigationOn = navSetting

/** A setting changed: Navigation itself, or one the map is built from. */
export function navigationSettingChanged(key: string): void {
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
