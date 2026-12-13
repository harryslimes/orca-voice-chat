// Exact names: when what was said, less "open" or "go to", is exactly the name of one place ("Open chat UI",
// "open workspaces", "Open activity"), that place is the answer, without asking the decision model. Names are a
// leaf's label (less "settings", "Project " and the like) and the plain words people use for a Settings page or a
// view (PAGE_ALIASES, COMMAND_LABELS). Only safe moves: opening a place. Two places with the name: no answer.
import { COMMAND_LABELS, leaves, PAGE_ALIASES, type NavMap } from './map.ts'
import { riskOf } from './risk.ts'
import { stem } from './retrieve.ts'

const FILLER = /\b(?:um+|uh+|er+|erm|okay|ok|hey|orca|please|can you|could you|just|now)\b/g
const LEAD = /^(?:(?:go|switch|take me|bring me|jump|navigate) to|open(?: up)?|show(?: me)?|bring up|display|goto)\s+/
const ARTICLE = /^(?:the|my)\s+/
const TAIL = /\s+(?:settings?|settings page|page|view|menu|panel|tab|window|screen|project|workspace)$/

/** Settings page titles that also name other things: said alone, they are not the page. */
const AMBIGUOUS_TITLES = new Set(['terminal', 'browser', 'git', 'voice', 'mobile', 'plugins', 'tasks', 'automations', 'artifacts', 'agents', 'chat', 'general', 'advanced', 'integrations', 'bots', 'project settings'])

/** Lowercase words, hyphens and slashes as spaces, each word stemmed: "Workspaces" and "workspace" are one name. */
export function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9&\s/_-]+/g, ' ')
    .replace(/[/_-]+/g, ' ')
    .replace(/&/g, ' and ')
    .split(/\s+/)
    .filter(Boolean)
    .map(stem)
    .join(' ')
}

/** What was said, as names to look up: the whole, and without a trailing "settings", "view", "menu"... */
export function spokenNames(utterance: string): string[] {
  let t = utterance.toLowerCase().replace(/[.,!?;:"]+/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim()
  t = t.replace(LEAD, '').replace(ARTICLE, '').trim()
  if (!t) return []
  const out = new Set([normName(t)])
  const bare = t.replace(TAIL, '').trim()
  if (bare && bare !== t) out.add(normName(bare))
  return [...out].filter(Boolean)
}

/** Names a palette command answers to that its label does not say ("toggle sidebar" is the workspaces sidebar's toggle). */
export const EXTRA_NAMES: Record<string, string[]> = {
  'sidebar.left.toggle': ['toggle sidebar', 'toggle the sidebar'],
  'sidebar.groupBy.none': ['ungroup', 'ungroup workspaces', 'ungroup the workspaces', 'stop grouping', 'no grouping', "don't group"],
  'sidebar.sortBy.manual': ['sort manually', 'sort workspaces manually', 'manual sort', 'manual order']
}

/** The names a leaf answers to exactly. */
export function leafNames(map: NavMap, id: string): string[] {
  const n = map.nodes[id]
  if (!n?.action) return []
  const names = [n.label]
  const a = n.action
  if (a.type === 'settings.open') {
    // "Open appearance" is the page; "open the terminal" or "open voice" may mean something else.
    const bare = n.label.replace(/\s+settings$/i, '')
    if (!AMBIGUOUS_TITLES.has(bare.toLowerCase())) names.push(bare)
    for (const alias of (PAGE_ALIASES[a.page] ?? '').split(',')) if (alias.trim()) names.push(alias.trim())
  }
  if (id.startsWith('proj:')) names.push(n.label.replace(/^Project\s+/, ''))
  if (id.startsWith('cmd:')) {
    const own = COMMAND_LABELS[id.slice(4)]
    // The phrases after the hint's colon: "the workspaces view: workspace list, workspaces menu, ...".
    if (own) for (const phrase of own.hint.replace(/^[^:]*:/, '').split(',')) if (phrase.trim()) names.push(phrase.trim())
    if (own) names.push(own.hint.replace(/:.*$/, '').replace(/^the\s+/, ''))
    names.push(...(EXTRA_NAMES[id.slice(4)] ?? []))
  }
  return [...new Set(names.map(normName).filter(Boolean))]
}

/**
 * The one leaf whose name is what was said, or null. Safe leaves; with `undoable`, the undoable ones too
 * (a toggle named exactly runs at once, as the undo is the safety: turn.ts).
 */
export function exactLeaf(map: NavMap, utterance: string, undoable = false, commands = false): string | null {
  const said = new Set(spokenNames(utterance))
  if (!said.size) return null
  const hits = new Set<string>()
  for (const id of leaves(map)) {
    const a = map.nodes[id]?.action
    const risk = a ? riskOf(a).risk : 'irreversible'
    // "commands": an Orca palette command named exactly may be irreversible too: it asks first (turn.ts).
    const ok = risk === 'safe' || (undoable && risk === 'undoable') || (commands && id.startsWith('cmd:'))
    if (!a || !ok || id.startsWith('new:')) continue
    if (leafNames(map, id).some((n) => said.has(n))) hits.add(id)
  }
  return hits.size === 1 ? [...hits][0] : null
}

const FILLER_WORDS = new Set(['to', 'in', 'the', 'a', 'an', 'of', 'on', 'for', 'and', 'my', 'this'])
const plain = (s: string): string[] => normName(s).split(' ').filter((w) => w && !FILLER_WORDS.has(w))

/**
 * A Voice panel control said with more after it: "Pinned to new chat in Governor Desk" is the panel's
 * "Pin to <chat>" switch, whose label carries the chat's name. When what was said starts with the short
 * name of exactly one safe "Voice panel:" command (two words or more), that command is the answer.
 */
export function leadingPanelCommand(map: NavMap, utterance: string): string | null {
  let t = utterance.toLowerCase().replace(/[.,!?;:"]+/g, ' ').replace(FILLER, ' ').replace(/\s+/g, ' ').trim()
  t = t.replace(LEAD, '').trim()
  const said = plain(t)
  const hits: string[] = []
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    if (!n?.action || n.action.type !== 'commands.execute' || !/^Voice panel:/.test(n.label) || riskOf(n.action).risk !== 'safe') continue
    const short = plain(n.label.replace(/^Voice panel:\s*/, '').replace(/\(.*$/, ''))
    if (short.length >= 2 && short.every((w, i) => said[i] === w)) hits.push(id)
  }
  return hits.length === 1 ? hits[0] : null
}
