// What a project and the app's theme can be told by voice: "collapse OpenResearcher", "hide project X",
// "remove project X", "change theme to light". These are actions, never places: the words are read here,
// before the model, so "collapse X" never opens X. Each runs through a host method Orca Dev adds in
// feat/test4-host (project.setCollapsed, project.remove, appSettings.set; project.setHidden is host API
// 1.9). A method the host lacks is said plainly ("I can't do that by voice yet") and nothing moves.
// Pure: turn.ts plans, the worker performs (perform, 'host.call').
import { leaves, spokenName, type NavMap, type NavNode } from './map.ts'
import { EXTRA_NAMES, normName, spokenNames } from './exact.ts'
import { TEST4_COMMAND_LABELS } from './commands-test4.ts'
import { ownPanelNode } from './own-panel.ts'

export const HOST_METHODS = {
  collapse: 'project.setCollapsed',
  remove: 'project.remove',
  hide: 'project.setHidden',
  theme: 'appSettings.set'
} as const

export const CANT_YET = "I can't do that by voice yet"

export type ProjectOp = 'collapse' | 'expand' | 'hide' | 'show' | 'remove'
export type HostIntent = { kind: 'project'; op: ProjectOp; name: string } | { kind: 'theme'; value: 'light' | 'dark' | 'system' }

const plain = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[.,!?;:"]+/g, ' ')
    .replace(/\b(?:um+|uh+|okay|ok|hey|orca|please|now|just|so|can you|could you)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const PROJECT_VERB: Record<string, ProjectOp> = { collapse: 'collapse', fold: 'collapse', expand: 'expand', unfold: 'expand', hide: 'hide', unhide: 'show', show: 'show', remove: 'remove', delete: 'remove' }
/** "collapse OpenResearcher", "hide the project voice chat", "remove project X", "delete the X project". */
const PROJECT = /^(collapse|fold|expand|unfold|hide|unhide|show|remove|delete) (?:the )?(?:(project) )?(.+?)(?: (project))?$/
/** Words after the verb that name something other than a project. */
const NOT_A_PROJECT = /^(?:all|every|the )?(?:projects?|servers?|server groups?|chats?|sidebar|panel|tabs?|workspaces?)\b|\b(?:sidebar|panel|tab)$/

const THEME = /^(?:(?:change|switch|set|make|turn|use)(?: the)?(?: app)?(?: theme| appearance| mode| colou?r scheme| it)? (?:to |into )?(?:the )?|(?:go|switch) )?(light|dark|system|auto(?:matic)?)(?: (?:theme|mode|appearance))?$/
const THEME_TO = /^(?:theme|appearance|mode)(?: to)? (light|dark|system)$/

/** The action the words ask of a project or the theme, or null. */
export function hostIntentOf(utterance: string): HostIntent | null {
  const t = plain(utterance)
  const theme = THEME.exec(t) ?? THEME_TO.exec(t)
  if (theme && (/\b(?:theme|mode|appearance|colou?r)\b/.test(t) || /^(?:change|switch|set|make|turn|use)\b/.test(t))) {
    const v = theme[1].startsWith('auto') ? 'system' : (theme[1] as 'light' | 'dark' | 'system')
    return { kind: 'theme', value: v }
  }
  const m = PROJECT.exec(t)
  if (!m) return null
  const op = PROJECT_VERB[m[1]]
  const name = m[3].trim()
  const saidProject = !!(m[2] || m[4])
  if (!name || NOT_A_PROJECT.test(name)) return null
  // "show X" is also a place or a panel: it is a project's action only when "project" is said.
  if (op === 'show' && !saidProject) return null
  return { kind: 'project', op, name }
}

/** A project of the map by its name: its id and how the map writes it. Null when none is, or several are. */
export function projectByName(map: NavMap, name: string): { id: string; name: string } | null {
  // Said names lose their case and spacing: "open researcher" is OpenResearcher.
  const compact = (x: string): string => x.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const want = compact(name)
  const found = new Map<string, string>()
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    // "New chat in <project>" is there for every project with a workspace; "Project <name>" for one with several.
    // A workspace leaf names its project too ("project Alpha, branch main"): a hidden project has only these.
    const fromWs = id.startsWith('ws:') && n?.project ? /(?:^|, )project (.+?)(?: \(".*?"\))?(?:,|$)/.exec(n.hint ?? '')?.[1] : undefined
    const pid = id.startsWith('new:') && !id.startsWith('new:ws:') ? id.slice(4) : id.startsWith('proj:') ? id.slice(5) : fromWs ? n!.project! : null
    if (!pid || !n) continue
    const label = fromWs ?? (id.startsWith('new:') ? n.label.replace(/^New chat in /, '') : n.label.replace(/^Project /, ''))
    const short = label.split('/').pop() ?? label
    if (compact(label) === want || compact(short) === want || compact(spokenName(label)) === want) found.set(pid, label)
  }
  if (found.size !== 1) return null
  const [[id, label]] = [...found]
  return { id, name: label }
}

/** The node that does it, or why it can't be done. Null: the words are not about a known project. */
export function hostNode(map: NavMap, intent: HostIntent, has: (method: string) => boolean): { node: NavNode } | { cannot: string } | null {
  if (intent.kind === 'theme') {
    if (!has(HOST_METHODS.theme)) return { cannot: CANT_YET }
    return { node: { id: `host:theme:${intent.value}`, kind: 'action', label: `Change theme to ${intent.value}`, action: { type: 'host.call', method: HOST_METHODS.theme, params: { key: 'theme', value: intent.value }, done: `Theme set to ${intent.value}` }, source: 'live' } }
  }
  const p = projectByName(map, intent.name)
  if (!p) return null
  const method = intent.op === 'collapse' || intent.op === 'expand' ? HOST_METHODS.collapse : intent.op === 'remove' ? HOST_METHODS.remove : HOST_METHODS.hide
  if (!has(method)) return { cannot: CANT_YET }
  const params: Record<string, string | boolean> =
    intent.op === 'remove' ? { projectId: p.id } : method === HOST_METHODS.collapse ? { projectId: p.id, collapsed: intent.op === 'collapse' } : { projectId: p.id, hidden: intent.op === 'hide' }
  const verb = { collapse: 'Collapse', expand: 'Expand', hide: 'Hide', show: 'Show', remove: 'Remove' }[intent.op]
  // Removing opens Orca's own Remove Project dialog, which asks first (project.remove).
  const done = intent.op === 'remove' ? `Confirm in Orca's dialog to remove project ${p.name}` : `${{ collapse: 'Collapsed', expand: 'Expanded', hide: 'Hid', show: 'Showed' }[intent.op]} project ${p.name}`
  return { node: { id: `host:${intent.op}:${p.id}`, kind: 'action', label: `${verb} project ${p.name}`, action: { type: 'host.call', method, params, done }, source: 'live' } }
}

/**
 * A feat/test4-host sidebar command (commands-test4.ts) named by the words while the host does not list it:
 * its id, so the turn says CANT_YET instead of letting the model pick some other place. Null otherwise.
 */
export function missingCommand(map: NavMap, utterance: string): string | null {
  const said = new Set(spokenNames(utterance))
  for (const [id, { label, hint }] of Object.entries(TEST4_COMMAND_LABELS)) {
    if (map.nodes[`cmd:${id}`]) continue
    const names = [label, ...hint.replace(/^[^:]*:/, '').split(','), ...(EXTRA_NAMES[id] ?? [])].map((x) => normName(x.trim())).filter(Boolean)
    if (names.some((n) => said.has(n))) return id
  }
  return null
}

/**
 * What the words ask before any place is looked for: voice-nav's own panel, an action on a project or the
 * theme, or a sidebar command the host does not have yet. The node to run, or what to say instead; null:
 * the words are none of these (turn.ts goes on to the shortcuts and the model; eval/run.ts reads it too).
 */
export function wordsFirst(map: NavMap, utterance: string, has: (method: string) => boolean): { node: NavNode } | { cannot: string } | null {
  const panel = ownPanelNode(utterance)
  if (panel) return panel.action?.type === 'host.call' && has(panel.action.method) ? { node: panel } : { cannot: CANT_YET }
  const intent = hostIntentOf(utterance)
  const found = intent ? hostNode(map, intent, has) : null
  if (found) return found
  return missingCommand(map, utterance) ? { cannot: CANT_YET } : null
}
