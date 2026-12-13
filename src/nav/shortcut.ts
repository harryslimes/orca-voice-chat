// What is answered without the decision model: the words name the place or the chat for certain.
// Pure: turn.ts uses it, and so does the offline evaluation (eval/run.ts), so both agree.
//   - "home chat": a bot's home chat when there is one; with several, a question ("Did you mean A or B?").
//   - "start a chat in X" / "new chat in X": a new chat in that workspace or project (agent.launch).
//   - "open the chat in X": the chat already there (the newest, in the project's live workspace); never a new one.
//   - a place named exactly (exact.ts), and a Voice panel control said with its chat's name.
import { exactLeaf, leadingPanelCommand, leafNames, normName } from './exact.ts'
import { leaves, type NavMap, type NavNode } from './map.ts'
import { BACK_ID } from './history.ts'
import { BOT_HINT } from './bots.ts'
import { FORWARD_ID, historyCommand, type HistoryCommand } from './steps.ts'

export type Shortcut = { kind: 'node'; node: NavNode } | { kind: 'choose'; question: string; choices: string[] }

/**
 * What turn.ts answers before the model, as the offline evaluation reads it: a history command (its
 * option id), a choice of places (choose), or a node. Null: the model decides.
 */
export function preAnswer(map: NavMap, utterance: string): { nodeId: string | null; choose: boolean; history?: HistoryCommand } | null {
  const cmd = historyCommand(utterance)
  if (cmd) return { nodeId: cmd.dir === 'back' ? BACK_ID : FORWARD_ID, choose: false, history: cmd }
  const sc = shortcutFor(map, utterance)
  if (!sc) return null
  return sc.kind === 'choose' ? { nodeId: null, choose: true } : { nodeId: sc.node.id, choose: false }
}

export function shortcutFor(map: NavMap, utterance: string): Shortcut | null {
  const home = homeShortcut(map, utterance)
  if (home) return home
  const fresh = newChatShortcut(map, utterance)
  if (fresh) return { kind: 'node', node: fresh }
  const chat = openChatShortcut(map, utterance)
  if (chat) return { kind: 'node', node: chat }
  const id = exactLeaf(map, utterance) ?? exactLeaf(map, utterance, true) ?? exactLeaf(map, utterance, true, true) ?? leadingPanelCommand(map, utterance)
  return id ? { kind: 'node', node: map.nodes[id] } : null
}

/** The utterance as words, without the lead-in ("go to", "open") and the fillers. */
function bareWords(utterance: string): string {
  return utterance
    .toLowerCase()
    .replace(/[.,!?;:"]+/g, ' ')
    .replace(/\b(?:um+|uh+|okay|ok|hey|orca|please|now|just|so|can you|could you)\b/g, ' ')
    .replace(/^\s*(?:go to|open|show me|take me to|switch to|bring up)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

// ---- Home chats -----------------------------------------------------------------------------

/** "home chat", "the home chat", "my home chats": the words for a bot's home chat, said alone. */
const HOME_WORDS = /^(?:(?:the|my) )?home chats?$/
/** A leaf that is a home chat: labelled "... home chat", or a chat titled "Home" ("Home (chat in Big Boss)"). */
const HOME_LABEL = /\bhome chat\b|^home\b/i

/** The bot (its workspace's name) each home chat belongs to, by the map's leaves. */
export function homeChats(map: NavMap): { id: string; name: string }[] {
  const out: { id: string; name: string }[] = []
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    const a = n?.action
    if (!n || !a || (a.type !== 'chat.open' && a.type !== 'tabs.activate') || !HOME_LABEL.test(n.label)) continue
    const inWs = /\(chat in ([^)]+)\)$/.exec(n.label)?.[1]
    const ws = a.workspaceId ? map.nodes[`ws:${a.workspaceId}`]?.label : undefined
    const name = inWs ?? ws ?? n.label.replace(/\bhome chat\b/i, '').trim()
    out.push({ id, name })
  }
  if (out.length) return out
  // No chat titled Home in the map (a bot on a paired server): a bot's workspace, which opens on its Home chat.
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    if (id.startsWith('ws:') && n?.action?.type === 'workspace.open' && n.hint?.includes(BOT_HINT)) out.push({ id, name: n.label })
  }
  return out
}

/** "Did you mean A, B or C?" over the names. */
export function orNames(names: string[]): string {
  if (names.length <= 1) return names.join('')
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`
}

function homeShortcut(map: NavMap, utterance: string): Shortcut | null {
  if (!HOME_WORDS.test(bareWords(utterance))) return null
  const found = homeChats(map)
  if (!found.length) return null
  const names = [...new Set(found.map((h) => h.name))]
  if (names.length === 1) return { kind: 'node', node: map.nodes[found[0].id] }
  return { kind: 'choose', question: `Did you mean ${orNames(names)}?`, choices: names }
}

// ---- New chats ------------------------------------------------------------------------------

/** "start a chat in X", "new chat in X", "begin a session on X": the verb, a chat, and where. */
const NEW_CHAT = /^(?:start|begin|launch|new)\s+(?:a |an |the )?(?:new )?(?:chat|session|agent)\s+(?:in|on|for)\s+(.+)$/

/** A workspace's names as people say them: its whole label, its name in brackets, and its project part. */
export function workspaceNames(label: string): { full: string; bracket: string; project: string } {
  const bracket = /\(([^)]+)\)/.exec(label)?.[1] ?? ''
  return { full: normName(label), bracket: normName(bracket), project: normName(label.replace(/\s*\(.*$/, '')) }
}

/**
 * A new chat in the workspace or project named. The project's own leaf answers to its name first, then a
 * workspace by its whole label or bracketed name, then by its project part (a project of one workspace).
 * Null when the name fits no place, or several.
 */
export function newChatShortcut(map: NavMap, utterance: string): NavNode | null {
  const m = NEW_CHAT.exec(bareWords(utterance))
  if (!m) return null
  const want = normName(m[1])
  if (!want) return null
  const projects: string[] = []
  const byFull: string[] = []
  const byBracket: string[] = []
  const byProject: string[] = []
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    if (!n?.action || n.action.type !== 'workspace.open' || n.action.elsewhere) continue
    if (id.startsWith('proj:') && leafNames(map, id).includes(want)) projects.push(id)
    if (!id.startsWith('ws:')) continue
    const names = workspaceNames(n.label)
    if (names.full === want) byFull.push(id)
    else if (names.bracket === want) byBracket.push(id)
    else if (names.project === want) byProject.push(id)
  }
  const pick = (ids: string[]): NavNode | null => {
    if (ids.length !== 1) return null
    const leaf = map.nodes[ids[0]]
    const wsId = leaf.action!.type === 'workspace.open' ? leaf.action.workspaceId : ''
    if (ids[0].startsWith('proj:')) {
      // A project's own "New chat in <project>" leaf, when the map has it; else a new node in its workspace.
      const own = map.nodes[`new:${ids[0].slice('proj:'.length)}`]
      if (own) return own
    }
    return { id: `new:ws:${wsId}`, kind: 'action', label: `New chat in ${leaf.label.replace(/^Project\s+/, '')}`, action: { type: 'agent.launch', workspaceId: wsId, agent: 'claude' }, source: 'live' }
  }
  if (projects.length === 1) return pick(projects)
  const ws = byFull.length || byBracket.length ? (byFull.length ? byFull : byBracket) : byProject
  return pick(ws)
}

// ---- Existing chats ---------------------------------------------------------------------------

/** "(open) the chat in X", "go to the session on X", "chat for X": a chat that is already there. */
const OPEN_CHAT = /^(?:the |my |a |an )?(?:chat|session|agent|conversation)\s+(?:in|on|for|of|from)\s+(?:the )?(.+?)(?:\s+(?:project|workspace))?$/

/**
 * The place named, for "open the chat in X": a project (its live workspace, as its project leaf or its
 * "New chat in" leaf chose it: the one with the newest chat) or a workspace. Null when the name fits none, or several.
 */
export function namedWorkspace(map: NavMap, want: string): { workspaceId: string; leafId: string | null } | null {
  const projects = new Map<string, { workspaceId: string; leafId: string | null }>()
  const byFull: string[] = []
  const byBracket: string[] = []
  const byProject: string[] = []
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    const a = n?.action
    if (!n || !a) continue
    if (id.startsWith('proj:') && a.type === 'workspace.open' && leafNames(map, id).includes(want)) projects.set(id.slice(5), { workspaceId: a.workspaceId, leafId: id })
    else if (id.startsWith('new:') && !id.startsWith('new:ws:') && a.type === 'agent.launch' && normName(n.label.replace(/^New chat in /, '')) === want && !projects.has(id.slice(4))) {
      projects.set(id.slice(4), { workspaceId: a.workspaceId, leafId: map.nodes[`ws:${a.workspaceId}`] ? `ws:${a.workspaceId}` : null })
    }
    if (!id.startsWith('ws:') || a.type !== 'workspace.open') continue
    const names = workspaceNames(n.label)
    if (names.full === want) byFull.push(id)
    else if (names.bracket === want) byBracket.push(id)
    else if (names.project === want) byProject.push(id)
  }
  if (projects.size === 1) return [...projects.values()][0]
  if (projects.size > 1) return null
  const ws = byFull.length || byBracket.length ? (byFull.length ? byFull : byBracket) : byProject
  if (ws.length !== 1) return null
  const a = map.nodes[ws[0]].action as { workspaceId: string }
  return { workspaceId: a.workspaceId, leafId: ws[0] }
}

/**
 * "Open the chat in tools/picopedia": the chat already in that project's live workspace (the newest first: the
 * map lists chats newest first), or the workspace itself when it has none (no chat is started: only "new chat"
 * starts one). Null when the words are not this, or name no single place.
 */
export function openChatShortcut(map: NavMap, utterance: string): NavNode | null {
  const m = OPEN_CHAT.exec(bareWords(utterance))
  if (!m) return null
  const want = normName(m[1])
  if (!want) return null
  const place = namedWorkspace(map, want)
  if (!place) return null
  for (const n of Object.values(map.nodes)) {
    const a = n.action
    if (!a) continue
    if (a.type === 'chat.open' && a.workspaceId === place.workspaceId) return n
    if (a.type === 'tabs.activate' && a.workspaceId === place.workspaceId && /^chat tab\b/.test(n.hint ?? '')) return n
  }
  return place.leafId ? map.nodes[place.leafId] : null
}
