// Decides whether a finished transcript is a navigation command (for voice-nav) or dictation (for
// the chat). Pure: no I/O, so the rules are tested on their own. The user-facing rules are in the
// README's Navigation section.

// What the transcriber may write for "Orca". Compared case-insensitively; a space makes a two-word alias.
export const DEFAULT_WAKE_WORDS = 'orca, orka, orcas, or ca, okra'
// An armed turn ("Orca." on its own, or the nav key) counts for this long in automatic turn taking.
export const NAV_ARM_MS = 8000
// Navigation on its own (voice mode off): the microphone stays open this long for the turn.
export const NAV_LISTEN_MS = 8000
// Longest a navigation-only session waits for its spoken answer to finish before it closes.
export const NAV_SPEAK_MAX_MS = 15000
export const NAV_UNAVAILABLE = "Navigation isn't available right now."
// After a navigation answer has been spoken, a follow-up command ("open appearance") needs no wake word
// or key for this long. Only a turn that starts with a command verb counts; anything else is dictation.
export const NAV_FOLLOW_MS = 6000

// A word right after the wake word that makes the turn a command: "Orca, show me the ports".
const NAV_VERBS = new Set([
  'go', 'open', 'show', 'switch', 'take', 'jump', 'focus', 'close', 'hide', 'toggle', 'back', 'forward',
  'next', 'previous', 'find', 'bring', 'maximize', 'minimize', 'restore', 'select', 'pick', 'approve', 'allow',
  'deny', 'answer', 'undo', 'cancel', 'revert'
])
// Punctuation that can follow the wake word, and the space around it.
const PUNCT_AFTER = /^\s*[,.:!?-]/
const LEAD_PUNCT = /^[\s,.:!?-]+/
// "hey", "ok" or "okay" before the wake word ("Okay Orca, next tab"). `\b` keeps "okra" and "heyorca" whole.
const GREETING = /^(?:(?:hey|ok|okay)\b[,.!]?\s*)+/i

export type NavDecision =
  | { nav: false; reason: string }
  | { nav: true; utterance: string; reason: 'wake-word' | 'armed' | 'follow-up' }
  // The wake word with nothing after it: navigation is armed for the next turn.
  | { nav: 'arm' }

// The `navWakeWords` setting: comma-separated. Letters and spaces only, lowercased.
export function parseWakeWords(setting: string): string[] {
  const words = setting
    .split(',')
    .map((w) => w.toLowerCase().replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim())
    .filter((w) => w.length > 0)
  return [...new Set(words)]
}

// A wake word at the end: ", Orca" (after a comma, with or without a full stop) or "Orca." (after a word,
// with its full stop). Returns the words before it, or null. The owner's "Open the voice chat workspace, Orca."
// The utterance is checked for a nav verb by the caller; "tell the orca." has none, so it stays dictation.
function beforeTrailingWakeWord(text: string, words: string[]): string | null {
  for (const word of words) {
    const alias = word.split(' ').join('\\s+')
    const comma = new RegExp(`^(.+?)\\s*,\\s*${alias}[.!?]*$`, 'iu').exec(text)
    if (comma) return comma[1]
    const stop = new RegExp(`^(.+?)\\s+${alias}[.!?]+$`, 'iu').exec(text)
    if (stop) return stop[1]
  }
  return null
}

// The text with a trailing wake word taken off, for an armed turn.
function dropTrailingWakeWord(text: string, words: string[]): string {
  return beforeTrailingWakeWord(text, words)?.replace(/[.,;:!?\s]+$/, '') ?? text
}

// The text after the wake word, or null when it doesn't start with one. The word has to end there:
// "orca's" (possessive) and "orcas" when only "orca" is listed don't match.
function afterWakeWord(text: string, words: string[]): string | null {
  for (const word of words) {
    const pattern = new RegExp(`^${word.split(' ').join('\\s+')}(?![\\p{L}'’])`, 'iu')
    const m = pattern.exec(text)
    if (m) return text.slice(m[0].length)
  }
  return null
}

// Sticky command mode (the command-mode key): every turn is navigation until the key is pressed again
// or one of these is said. A bare "stop" needs the wake word ("Orca, stop"); the others don't.
const COMMAND_MODE_EXITS = new Set([
  'stop navigation', 'stop navigating', 'exit command mode', 'leave command mode', 'end command mode',
  'stop command mode', 'command mode off', 'turn off command mode', 'exit navigation'
])

// Said while voice mode is on, these enter command mode as the command-mode key does. "start navigation" and
// "start command mode" need no wake word; "start" and "command mode" alone do ("Orca, start").
const COMMAND_MODE_STARTS = new Set(['start navigation', 'start navigating', 'start command mode', 'command mode on', 'enter command mode'])
const COMMAND_MODE_STARTS_AFTER_WAKE = new Set(['start', 'command mode', 'start commands', 'commands'])

export function entersCommandMode(transcript: string, wakeWords: string[]): boolean {
  const text = transcript.trim().replace(GREETING, '')
  const rest = afterWakeWord(text, wakeWords)
  const words = (rest ?? text).toLowerCase().replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^please /, '').replace(/ please$/, '')
  if (COMMAND_MODE_STARTS.has(words)) return true
  return rest !== null && COMMAND_MODE_STARTS_AFTER_WAKE.has(words)
}

export function exitsCommandMode(transcript: string, wakeWords: string[]): boolean {
  const text = transcript.trim().replace(GREETING, '')
  const rest = afterWakeWord(text, wakeWords)
  const words = (rest ?? text).toLowerCase().replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^please /, '').replace(/ please$/, '')
  if (COMMAND_MODE_EXITS.has(words)) return true
  return rest !== null && (words === 'stop' || words === 'stop it' || words === 'that s all' || words === 'done')
}

// Words that can come before a follow-up's verb: "and now open the terminal", "then show the ports".
const FOLLOW_LEAD = /^(?:(?:and|now|then|also|so|okay|ok|please|can you|could you)\b[,.]?\s*)+/i

// `followUp`: within NAV_FOLLOW_MS of a spoken navigation answer, a turn that starts with a command verb
// is a command without the wake word.
export function detectNav(transcript: string, opts: { wakeWords: string[]; armed: boolean; followUp?: boolean }): NavDecision {
  const trimmed = transcript.trim()
  if (!trimmed) return { nav: false, reason: 'empty' }
  // Keep "Okay." whole if that is all there is: it is still a non-empty turn.
  const text = trimmed.replace(GREETING, '') || trimmed
  const rest = afterWakeWord(text, opts.wakeWords)

  // Armed, any turn is a command. A leading wake word is taken off, not required.
  if (opts.armed) {
    const utterance = dropTrailingWakeWord((rest ?? text).replace(LEAD_PUNCT, '').trim(), opts.wakeWords).trim()
    return utterance ? { nav: true, utterance, reason: 'armed' } : { nav: 'arm' }
  }

  if (rest === null) {
    const before = beforeTrailingWakeWord(text, opts.wakeWords)
    const words = before?.trim() ?? ''
    const verb = /^(\p{L}+)/u.exec(words)?.[1].toLowerCase()
    if (verb && NAV_VERBS.has(verb)) return { nav: true, utterance: words.replace(/[.,;:!?\s]+$/, ''), reason: 'wake-word' }
    if (opts.followUp) {
      const said = text.replace(FOLLOW_LEAD, '').trim()
      const first = /^(\p{L}+)/u.exec(said)?.[1].toLowerCase()
      if (first && NAV_VERBS.has(first)) return { nav: true, utterance: said.replace(/[.,;:!?\s]+$/, ''), reason: 'follow-up' }
    }
    return { nav: false, reason: 'no wake word' }
  }
  if (PUNCT_AFTER.test(rest)) {
    const utterance = rest.replace(LEAD_PUNCT, '').trim()
    return utterance ? { nav: true, utterance, reason: 'wake-word' } : { nav: 'arm' }
  }
  if (!rest.trim()) return { nav: 'arm' }
  const verb = /^\s+(\p{L}+)/u.exec(rest)?.[1].toLowerCase()
  if (verb && NAV_VERBS.has(verb)) return { nav: true, utterance: rest.trim(), reason: 'wake-word' }
  return { nav: false, reason: 'wake word, then not a command' }
}

// What voice-nav's `nav.go` returns (its result, with the fields the spoken answer needs).
// `pending`: an action voice-nav holds for a yes; `outcome` and `said` are set by voice-nav's reply
// contract when it confirms or cancels (the fallback route passes them through).
export type NavPending = { id: string; question: string; expiresInMs: number }
export type NavResult = {
  result: 'action' | 'none' | 'error'
  label?: string
  blocked?: string
  note?: string
  error?: string
  outcome?: NavOutcome
  said?: string
  pending?: NavPending
}
export type NavOutcome = 'went' | 'none' | 'blocked' | 'error' | 'confirm' | 'cancelled'
export type NavAnswer = { outcome: NavOutcome; said: string; pending?: NavPending }

// What the nav key does. Voice mode on: it arms the next turn (or sends it, in push to talk). Voice mode
// off: it opens the microphone for one navigation turn, with no chat. Pressed again while that is open,
// it closes it.
export type NavKeyAction = 'arm' | 'listen' | 'stop-listening'
export function navKeyAction(state: { voiceOn: boolean; navOnly: boolean }): NavKeyAction {
  if (state.navOnly) return 'stop-listening'
  return state.voiceOn ? 'arm' : 'listen'
}

// What the command-mode key does (sticky command mode). In it: leave it. Voice mode on (or a one-shot
// navigation listen open): enter it in that session. Voice mode off: open the microphone in command mode,
// with no chat; leaving it closes the microphone again.
export type CommandKeyAction = 'exit' | 'enter' | 'start'
export function commandKeyAction(state: { session: boolean; commandMode: boolean }): CommandKeyAction {
  if (state.commandMode) return 'exit'
  return state.session ? 'enter' : 'start'
}
export const COMMAND_MODE_ON = 'Command mode on'
export const COMMAND_MODE_OFF = 'Command mode off'

// Whether the turn after this outcome goes to voice-nav without a wake word: a confirm waits for a yes.
// Whether a follow-up command may come without the wake word after this outcome is spoken (NAV_FOLLOW_MS):
// any answer from voice-nav except a confirm (which arms the next turn) and a failure to reach it.
export function opensFollowUp(outcome: NavOutcome): boolean {
  return outcome !== 'confirm' && outcome !== 'error'
}

export function armsNextTurn(outcome: NavOutcome): boolean {
  return outcome === 'confirm'
}

// The spoken answer for a voice-nav result, and what happened. Nothing here reaches the chat.
export function navAnswer(r: NavResult): NavAnswer {
  if (r.outcome === 'confirm') return { outcome: 'confirm', said: r.said ?? r.pending?.question ?? '', pending: r.pending }
  if (r.outcome === 'cancelled') return { outcome: 'cancelled', said: r.said ?? 'Cancelled' }
  if (r.blocked) return { outcome: 'blocked', said: `Found ${r.label ?? 'it'}, but I can't go there: ${r.blocked}` }
  if (r.result === 'action') {
    const said = [`Now in ${r.label ?? 'there'}`, r.note].filter(Boolean).join('. ')
    return { outcome: 'went', said }
  }
  if (r.result === 'none') return { outcome: 'none', said: "I couldn't find that." }
  return { outcome: 'error', said: 'Navigation failed.' }
}
