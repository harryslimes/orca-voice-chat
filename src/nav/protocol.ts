// The panel <-> worker contract for navigation (and what `orca plugin dev request` can call).
import type { Catalog } from './catalog.ts'
import type { NavMap, Snapshot } from './map.ts'
import type { NavHistory } from './history.ts'
import type { Outcome } from './decide.ts'

/** `blocked`: the model found it, but Orca won't let a plugin go there (e.g. another server). */
export type GoResult = Outcome & {
  utterance: string
  label?: string
  performed?: string
  blocked?: string
  /** Got close, not all the way (e.g. a chat's workspace, not the chat tab). */
  note?: string
  dryRun?: boolean
  /** 'place': the person is now somewhere; 'action': something was done (a toggle, a setting, an answer). */
  doneKind?: 'place' | 'action'
  /** The turn asks first: the question read back, and the window for a yes (confirm.ts). */
  ask?: { id: string; question: string; expiresInMs: number }
  /** A pending confirmation was dropped (no, anything else, or past the window). */
  cancelled?: boolean
  /** What is said for a turn that did something, when it is not the default ("Approved ..."). */
  spoken?: string
  /** A change was reversed (undo.ts), and the walk window was open. */
  undone?: { what: string; walked: boolean }
  /** The place asked for is the one on screen: nothing moved. */
  alreadyThere?: boolean
  /** The "Say where I landed" setting is off: a place move says nothing. */
  quiet?: boolean
  /** Several places answer to the words: the question to ask, and the names it offers. */
  choose?: { question: string; choices: string[] }
}
/**
 * What a navigation turn (navGo) and `nav.go` return (VN-1): the outcome, a sentence to speak, the target,
 * the decision steps and the time. Also carries the legacy fields (result, label, blocked, note, error).
 */
export type NavReply = {
  /** 'confirm': said is the question, and the next turn answers it (the nav gate routes that turn here, see README). 'cancelled': a pending confirmation was dropped. */
  outcome: 'went' | 'none' | 'blocked' | 'error' | 'confirm' | 'cancelled'
  /** What to say. Empty for a place move when "Say where I landed" is off. */
  said: string
  /** Set with outcome 'none' when the words named several places: the names to choose from. */
  choices?: string[]
  target?: { id: string; label: string }
  /** Set with outcome 'confirm': the window, in ms, for the next turn. */
  pending?: { id: string; question: string; expiresInMs: number }
  steps: number
  ms: number
  result?: GoResult['result']
  label?: string
  blocked?: string
  note?: string
  error?: string
}
export type MapSummary = { orcaVersion: string; hostApi: string; builtAt: number; nodes: number; actions: number; rebuiltBecause?: string; dirty: boolean }

declare module 'orca' {
  interface PluginRequests {
    'nav.summary': { output: MapSummary }
    'nav.rebuild': { output: MapSummary }
    'nav.map': { output: NavMap }
    /** The navigation history: the stack of places, the person's position in it, and the walk's last move. */
    'nav.history': { output: NavHistory }
    /** The raw inputs of the map, for the offline evaluation's fixture. */
    'nav.inputs': { output: { snapshot: Snapshot; catalog: Catalog } }
    /** Performs one action directly (debug and evaluation). */
    'nav.perform': { input: { nodeId: string }; output: { performed: string } }
    /** Sets plugin settings (setup from the CLI: `orca plugin dev request . nav.configure --data '{...}'`). */
    'nav.configure': { input: Record<string, string | number | boolean>; output: { ok: true } }
    /** The view in front and the Settings page, as the history reads them. */
    'nav.ui': { output: { view: string; settingsPage: string | null } }
    'nav.go': { input: { utterance: string; dryRun?: boolean }; output: NavReply }
  }
  interface PluginPanelEvents {
    'nav.result': GoResult
  }
}
