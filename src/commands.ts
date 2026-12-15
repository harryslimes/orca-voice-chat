// Spoken commands: a turn that starts with the command word ("Orca, new chat with Sonnet") is
// handled by the plugin instead of being sent to the chat as a message. Rules, not a model: the
// command word must come first, and the rest is matched against a few fixed shapes and against
// Orca's own model catalogue, so a command either does exactly what it says or asks.
// Pure: worker.ts does the CLI calls (see runCommand there).

// One of the agent's models, as `orca agent models --json` lists it.
export type CatalogModel = {
  id: string
  // The full model id an alias ("haiku") stands for. Launch with this: Orca refuses an effort
  // with some aliases ("model haiku does not support effort low") but takes the full id.
  resolvedModel?: string
  label?: string
  isDefault?: boolean
  efforts?: { value: string; label?: string }[]
}

export type Command =
  // A fresh chat in the same workspace, optionally on another model or effort.
  | { kind: 'new'; model?: string; effort?: string }
  // Change the chat's model (and maybe effort): in place where the agent can, else a fresh chat.
  | { kind: 'model'; model: string; effort?: string }
  | { kind: 'effort'; effort: string }
  // A chat command ("compact" sends /compact). `args` is passed after it.
  | { kind: 'slash'; name: string; args: string }
  | { kind: 'help' }
  // The command word, then nothing this understands.
  | { kind: 'unknown'; rest: string }

// Chat commands that can be said by name. Anything else goes through "run <name>". Multi-word
// names are said as words ("security review").
export const SPOKEN_SLASH: Record<string, string> = {
  compact: 'compact',
  clear: 'clear',
  context: 'context',
  cost: 'cost',
  usage: 'usage',
  init: 'init',
  review: 'review',
  'security review': 'security-review',
  memory: 'memory',
  todos: 'todos'
}
// Commands that lose work or context: read back, and only run on "yes".
export const NEEDS_CONFIRM = new Set(['clear'])
// Commands whose words after the name are passed on ("compact, keep the API notes").
const TAKES_ARGS = new Set(['compact', 'review', 'security-review', 'init'])

const NUMBERS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8',
  nine: '9', ten: '10', eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16',
  twenty: '20', thirty: '30', 'thirty five': '35', 'twenty seven': '27'
}

// Lower case, digits for number words ("five point five" -> "5.5"), no punctuation but dots in numbers.
export function spoken(text: string): string {
  let t = ` ${text.toLowerCase().replace(/[“”"'’!?,;:()]/g, ' ').replace(/\s+/g, ' ')} `
  for (const [w, d] of Object.entries(NUMBERS).sort((a, b) => b[0].length - a[0].length))
    t = t.replace(new RegExp(` ${w}(?= )`, 'g'), ` ${d}`)
  t = t.replace(/ (\d+) point (\d+)(?= )/g, ' $1.$2')
  t = t.replace(/\.(?=\s|$)/g, ' ') // sentence full stops, not decimal points
  return t.replace(/\s+/g, ' ').trim()
}

// Words the transcriber writes for the command word. Orca comes out as "Orka" now and then.
function wordForms(word: string): string[] {
  const w = word.trim().toLowerCase()
  return w === 'orca' ? ['orca', 'orka'] : [w]
}

// The turn after the command word, or null when the turn isn't a command. "Hey Orca, …" counts.
export function afterCommandWord(text: string, word: string): string | null {
  if (!word.trim()) return null
  const t = spoken(text)
  for (const w of wordForms(word)) {
    const m = new RegExp(`^(?:(?:hey|ok|okay|right) )?${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)(.*)$`).exec(t)
    if (m) return m[1].trim()
  }
  return null
}

const EFFORT_WORDS: [RegExp, string][] = [
  [/\b(?:extra|very|x) high\b|\bxhigh\b/, 'xhigh'],
  [/\b(?:max|maximum)\b/, 'max'],
  [/\b(?:minimal|minimum)\b/, 'minimal'],
  [/\bno thinking\b|\bthinking off\b|\boff\b|\bnone\b/, 'off'],
  [/\bhigh\b/, 'high'],
  [/\b(?:medium|normal)\b/, 'medium'],
  [/\blow\b/, 'low']
]

// The effort level named in a phrase, and the phrase without it.
export function takeEffort(rest: string): { effort?: string; rest: string } {
  for (const [re, value] of EFFORT_WORDS) {
    const m = re.exec(rest)
    if (m) {
      const left = (rest.slice(0, m.index) + ' ' + rest.slice(m.index + m[0].length))
        .replace(/\b(?:on|at|with|to)?\s*(?:effort|reasoning|thinking)(?: level)?\b/g, ' ')
        .replace(/\b(?:on|at)\s*$/, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      return { effort: value, rest: left }
    }
  }
  return { rest }
}

// Filler around a model's name: "switch to the Sonnet model, please".
const FILLER = /\b(?:the|a|an|model|models|please|with|using|use|on|in|to|for|chat|session|conversation|now|instead)\b/g

function modelPhrase(words: string): string {
  return words.replace(FILLER, ' ').replace(/\s+/g, ' ').trim()
}

export function parseCommand(text: string, word: string): Command | null {
  const after = afterCommandWord(text, word)
  if (after === null) return null
  const rest = after.replace(/^(?:can you|could you|please|would you)\s+/, '').trim()
  if (!rest || /^(?:help|commands|what can you do|what commands)\b/.test(rest)) return { kind: 'help' }

  // "new chat", "start a new session with Sonnet on high", "new Opus chat"
  const fresh = /^(?:start|open|make|begin|create)?\s*(?:a\s+)?(?:new|fresh)\s+(.*)$/.exec(rest)
  if (fresh && /\b(?:chat|session|conversation)\b/.test(fresh[1])) {
    const { effort, rest: left } = takeEffort(fresh[1])
    const model = modelPhrase(left)
    return { kind: 'new', ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
  }

  // "run delegate", "run security review": any chat command by name.
  const run = /^(?:run|slash|command)\s+(.+)$/.exec(rest)
  if (run) return slash(run[1], true)

  // "effort high", "set reasoning to max", "high effort", "think harder" is not a level: not matched.
  if (/\b(?:effort|reasoning|thinking)\b/.test(rest)) {
    const { effort } = takeEffort(rest)
    if (effort) return { kind: 'effort', effort }
  }

  // "switch to Haiku", "use Qwen 4 on high", "change the model to Opus", "model Sonnet"
  const change = /^(?:switch|change|swap|move|go)(?:\s+(?:the\s+)?model)?\s+(?:to|over to)\s+(.+)$|^(?:use|model|set model to|set the model to)\s+(.+)$/.exec(rest)
  if (change) {
    const { effort, rest: left } = takeEffort(change[1] ?? change[2])
    const model = modelPhrase(left)
    if (model) return { kind: 'model', model, ...(effort ? { effort } : {}) }
    if (effort) return { kind: 'effort', effort }
  }

  const named = slash(rest, false)
  if (named) return named
  return { kind: 'unknown', rest }
}

function slash(words: string, any: boolean): Command | null {
  const w = words.trim()
  for (const spokenName of Object.keys(SPOKEN_SLASH).sort((a, b) => b.length - a.length)) {
    if (w === spokenName || w.startsWith(`${spokenName} `)) {
      const name = SPOKEN_SLASH[spokenName]
      const args = TAKES_ARGS.has(name) ? w.slice(spokenName.length).replace(/^\s*(?:and\s+)?/, '').trim() : ''
      return { kind: 'slash', name, args }
    }
  }
  if (!any) return null
  // "run delegate the tests": the first word is the command, the rest its arguments.
  const [first, ...more] = w.split(' ')
  return /^[a-z][a-z0-9-]*$/.test(first) ? { kind: 'slash', name: first, args: more.join(' ') } : null
}

// "Yes" / "no" for a command waiting on confirmation, with or without the command word.
export function confirmation(text: string, word: string): boolean | null {
  const t = (afterCommandWord(text, word) ?? spoken(text)).replace(/\s+(?:please|thanks|thank you)$/, '')
  if (/^(?:yes|yeah|yep|yup|sure|do it|go ahead|confirm|ok|okay|correct)(?: (?:do it|go ahead|please))?$/.test(t)) return true
  if (/^(?:no|nope|cancel|stop|don ?t|never ?mind|leave it)\b/.test(t)) return false
  return null
}

// ------------------------------------------------------------------ the model catalogue

// A model's searchable words: its label and id, split at punctuation and between letters and
// digits ("Qwen4" -> qwen 4, "oQ8e" -> oq8e oq 8 e), so "Qwen four eight" finds it.
export function modelTokens(m: CatalogModel): Set<string> {
  const out = new Set<string>()
  for (const raw of `${m.label ?? ''} ${m.id}`.toLowerCase().split(/[^a-z0-9.]+/)) {
    const tok = raw.replace(/^\.+|\.+$/g, '')
    if (!tok) continue
    out.add(tok)
    for (const part of tok.split(/(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])/)) if (part) out.add(part)
  }
  return out
}

export type ModelMatch =
  | { kind: 'one'; model: CatalogModel }
  | { kind: 'several'; models: CatalogModel[] }
  | { kind: 'none' }

// The catalogue models a spoken phrase names. Every word said must be in the model's words; among
// those, a model with fewer words besides wins (the plain "Sonnet 5.5" over a longer variant)
// only when it is the single shortest; otherwise the caller asks which.
export function matchModel(phrase: string, models: CatalogModel[]): ModelMatch {
  const words = spoken(phrase).split(' ').filter((w) => w && w !== 'bit' && w !== 'b')
  if (!words.length) return { kind: 'none' }
  const hits = models.filter((m) => {
    const toks = modelTokens(m)
    return words.every((w) => toks.has(w) || [...toks].some((t) => t.length > 3 && w.length > 3 && t.startsWith(w)))
  })
  if (hits.length === 0) return { kind: 'none' }
  if (hits.length === 1) return { kind: 'one', model: hits[0] }
  // "Sonnet" with "Sonnet 5.5" and "Sonnet 5.5 (1M context)" listed: the plain one.
  const size = (m: CatalogModel) => modelTokens(m).size
  const least = Math.min(...hits.map(size))
  const plain = hits.filter((m) => size(m) === least)
  if (plain.length === 1 && hits.every((m) => m === plain[0] || labelOf(m).startsWith(labelOf(plain[0]))))
    return { kind: 'one', model: plain[0] }
  return { kind: 'several', models: hits }
}

export function labelOf(m: CatalogModel): string {
  return (m.label || m.id).trim()
}

// The level to send for a spoken effort, from the levels the model takes; "max" falls back to the
// highest the model has, so "max" works on a model whose top level is xhigh.
export function effortFor(effort: string, m: CatalogModel | null): { value: string } | { error: string } {
  const levels = (m?.efforts ?? []).map((e) => e.value)
  if (!m || !levels.length) return { value: effort }
  if (levels.includes(effort)) return { value: effort }
  if (effort === 'max') return { value: levels[levels.length - 1] }
  if (effort === 'minimal' && levels.includes('low')) return { value: 'low' }
  return { error: `${labelOf(m).replace(/\s*·\s*/, ' ')} takes ${speakList(levels.map(effortName))}` }
}

export function effortName(level: string): string {
  return level === 'xhigh' ? 'extra high' : level === 'off' ? 'thinking off' : level
}

export function speakList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} or ${items[items.length - 1]}`
}

// What a model is called out loud: its label without the runner's prefix ("Splash · Qwen4 …").
export function spokenLabel(m: CatalogModel): string {
  return labelOf(m).replace(/^[^·]*·\s*/, '').replace(/\s*\(.*?\)\s*/g, ' ').trim()
}

export const HELP_TEXT =
  'You can say: new chat, optionally with a model and effort. Switch to a model. Effort high. ' +
  'Compact, clear, context or cost. Or run, then any command name.'
