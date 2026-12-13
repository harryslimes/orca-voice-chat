// The decision model interface, shaped after Jev's (as Oumi's write-up describes it): one `state`,
// one or more `choice` questions whose `criteria` map an option key to a description, and an
// answer that names one key, ideally with a probability per key. Keys are `o0`..`o255`: a
// dedicated model reads them as one reserved token each (<opt_0>..<opt_255>), one forward pass, no
// decoding. Two transports:
//   - 'jev':         POST {url}/decide with the request below; for a real decision server.
//   - 'openai-json': a chat model behind an OpenAI-compatible API (LiteLLM), forced to answer
//                    with a JSON schema whose `choice` is an enum of the keys. The stand-in.
import { CONTROL_BACK, CONTROL_NONE, DEFAULT_OPTIONS, leaves, type NavMap, type NavNode } from './map.ts'
import type { Retriever } from './retrieve.ts'
import { BACK_ID, ORCA_BACK_CMD } from './history.ts'
import { BEAM_ID, blocksFor, fitBlocks, slotsOf, type Block, type Screen } from './blocks.ts'
export { ANSWER_MENU_ID, BEAM_ID, type Block, type Screen } from './blocks.ts'

export type DecisionRequest = {
  model: string
  state: string
  /**
   * How many leading options are the same from request to request: the root block and the recent block
   * (blocks.ts), and the visible-now block when it is unchanged too. The server places its prompt-cache
   * boundary after them, so only the rest (the submenu, the tail and None) is recomputed. A server
   * without the field ignores it.
   */
  cache_boundary_after?: number
  /** 'choice': one option of many. 'noul': a yes/no question (criteria yes and no); the answer carries the probability of yes. */
  questions: Record<string, { type: 'choice' | 'noul'; instructions: string; criteria: Record<string, string> }>
}
export type DecisionAnswer = { choice: string; probabilities?: Record<string, number>; confidence?: number; /** A 'noul' question: the probability that the answer is yes. */ noul?: number }
export type DecisionResponse = { answers: Record<string, DecisionAnswer>; latencyMs: number; raw?: unknown }

export type DecisionConfig = {
  protocol: 'openai-json' | 'jev'
  /** Base URL: http://localhost:4000/v1 (LiteLLM) or http://gx10-224c:8094/v1 (a JEV-style server). */
  url: string
  model: string
  apiKey?: string
  timeoutMs?: number
  /** Extra fields merged into the OpenAI body (e.g. to turn reasoning off). */
  extraBody?: Record<string, unknown>
}

/** One option of a question: its key (by position), the map node it stands for, what it says, and its block (blocks.ts). */
export type Option = { key: string; id: string; text: string; block: Block }

export const INSTRUCTIONS =
  'The person said what is in <said>, by voice: expect ums, false starts and misheard words. ' +
  'Pick the one option that best moves the Orca app toward what they asked for. A menu option ' +
  'opens a narrower list: pick it when what they want is among the things it contains. ' +
  'When they ask for a chat, pick that chat (or the menu holding it), not its workspace. ' +
  'Names may be misheard (\"snow storm\" for snowstorm, \"onyx\" for onnx). ' +
  'Pick "None of these" only when they are not asking to go anywhere in Orca, or nothing here or inside a menu is related.'

/**
 * The options for one menu, keys by position, in blocks (blocks.ts): the root block, the recent block,
 * the visible-now block, the menu's own submenu (and Back, below the root), the per-turn tail, then None.
 * Over the budget, the blocks shrink in the order blocks.ts gives.
 */
export function optionsFor(map: NavMap, menuId: string, depth: number, screen?: Screen): Option[] {
  const b = fitBlocks(blocksFor(map, menuId, depth, screen), map.budget?.maxOptions, (id) => map.weights?.[id] ?? 0)
  return slotsOf(b).map((s, i) => ({ key: `o${i}`, id: s.id, text: describe(map.nodes[s.id], s.id, map), block: s.block }))
}

/** What a menu holds, as words the model can match: its leaves' labels, cut to a budget. */
export function preview(map: NavMap, menuId: string, budget = PREVIEW_CHARS): string {
  const names: string[] = []
  const seen = new Set<string>()
  const walk = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    const n = map.nodes[id]
    if (!n) return
    if (n.kind === 'action') names.push(n.label)
    else for (const c of n.children ?? []) walk(c)
  }
  for (const c of map.nodes[menuId]?.children ?? []) walk(c)
  let out = ''
  for (const [i, name] of names.entries()) {
    const next = out ? `${out}; ${name}` : name
    if (next.length > budget) return `${out}; and ${names.length - i} more`
    out = next
  }
  return out
}

/** Characters of preview per menu option: enough to name every workspace of a 60-workspace map. */
export const PREVIEW_CHARS = 2400

function describe(n: NavNode | undefined, id: string, map: NavMap): string {
  if (id === CONTROL_NONE) return 'None of these: nothing here fits what was said'
  if (id === CONTROL_BACK) return 'Back: go up to the previous list'
  if (id === BACK_ID && n) return `Go back: ${n.label.replace(/^(Go back to|Back to the start): /, '')} (${n.hint?.startsWith('the newest') ? 'the newest place' : 'the place you were at before'})`
  if (!n) return id
  // A project leaf opens a workspace but is a project, as it was when it ran project.open.
  const kind = n.kind === 'menu' ? 'Menu' : n.id.startsWith('proj:') ? 'Action' : n.action?.type === 'workspace.open' ? 'Workspace' : n.action?.type === 'terminal.focus' ? 'Terminal' : n.action?.type === 'chat.open' ? 'Chat' : 'Action'
  // The recent block (map.ts) says so, so the model can tell a recently used place from the rest.
  const base = `${kind}: ${n.label}${n.hint ? ` (${n.hint})` : ''}${map.recent?.includes(id) ? ' (recently used)' : ''}`
  return n.kind === 'menu' ? `${base}. Contains: ${preview(map, n.id)}` : base
}

export function stateText(utterance: string, map: NavMap, path: string[]): string {
  const where = path.map((id) => map.nodes[id]?.label ?? id).join(' > ')
  return `<said>${utterance}</said>\nCurrent list: ${where}`
}

/**
 * The request for one question. The boundary is after the root and recent blocks, and after the
 * visible-now block too when `visibleUnchanged` (the previous request had the same blocks 1-3).
 */
export function buildRequest(cfg: DecisionConfig, utterance: string, map: NavMap, path: string[], options: Option[], visibleUnchanged = false): DecisionRequest {
  const count = (...blocks: Block[]) => options.filter((o) => blocks.includes(o.block)).length
  return {
    model: cfg.model,
    state: stateText(utterance, map, path),
    cache_boundary_after: count('root', 'recent') + (visibleUnchanged ? count('visible') : 0),
    questions: { next: { type: 'choice', instructions: INSTRUCTIONS, criteria: Object.fromEntries(options.map((o) => [o.key, o.text])) } }
  }
}

type Fetch = typeof fetch

export async function decide(cfg: DecisionConfig, req: DecisionRequest, fetchImpl: Fetch = fetch): Promise<DecisionResponse> {
  const t0 = performance.now()
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), cfg.timeoutMs ?? 20000)
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`
    const base = cfg.url.replace(/\/+$/, '')
    if (cfg.protocol === 'jev') {
      const r = await fetchImpl(`${base}/decide`, { method: 'POST', headers, body: JSON.stringify(req), signal: ctl.signal })
      if (!r.ok) throw new Error(`decision server: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`)
      const body = (await r.json()) as { answers: Record<string, DecisionAnswer> }
      return { answers: body.answers, latencyMs: performance.now() - t0, raw: body }
    }
    const q = req.questions.next
    const keys = Object.keys(q.criteria)
    const listing = keys.map((k) => `${k}: ${q.criteria[k]}`).join('\n')
    const body = {
      model: cfg.model,
      temperature: 0,
      max_tokens: 400,
      messages: [
        { role: 'system', content: `You are a navigation decision model for the Orca app. ${q.instructions} Answer only with JSON: {"choice": "<option key>"}.` },
        { role: 'user', content: `${req.state}\n\nOptions:\n${listing}` }
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'decision',
          strict: true,
          schema: { type: 'object', properties: { choice: { type: 'string', enum: keys } }, required: ['choice'], additionalProperties: false }
        }
      },
      ...cfg.extraBody
    }
    const r = await fetchImpl(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal })
    const text = await r.text()
    if (!r.ok) throw new Error(`decision model: HTTP ${r.status} ${text.slice(0, 300)}`)
    const json = JSON.parse(text) as { choices?: { message?: { content?: string } }[] }
    const choice = parseChoice(json.choices?.[0]?.message?.content ?? '', keys)
    if (!choice) throw new Error(`decision model gave no valid option: ${(json.choices?.[0]?.message?.content ?? '').slice(0, 200)}`)
    return { answers: { next: { choice } }, latencyMs: performance.now() - t0, raw: json }
  } finally {
    clearTimeout(timer)
  }
}

/** The option key in a model's reply: strict JSON first, then the first `oN` it mentions. */
export function parseChoice(content: string, keys: string[]): string | null {
  const valid = new Set(keys)
  try {
    const m = /\{[\s\S]*\}/.exec(content)
    const v = m ? (JSON.parse(m[0]) as { choice?: unknown }).choice : undefined
    if (typeof v === 'string' && valid.has(v)) return v
  } catch {
    /* fall through */
  }
  for (const m of content.matchAll(/\bo(\d{1,3})\b/g)) if (valid.has(`o${m[1]}`)) return `o${m[1]}`
  return null
}

export type Step = {
  menu: string
  options: number
  choice: string
  chosenId: string
  latencyMs: number
  /** The server's token counts for this question, when it reports them (usage.input_tokens, cached_input_tokens). */
  inputTokens?: number
  cachedTokens?: number
  confidence?: number
  /** The probability of the chosen option's project: the option, plus the same project's other options (a project leaf and its workspaces). */
  placeConfidence?: number
  /** The likeliest other option that goes somewhere else (not "None of these", not the same project). */
  runnerUp?: number
}

/** The probability of the likeliest option that is another place: not the pick, its project, or a control. */
export function runnerUpOf(map: NavMap, options: Option[], chosenId: string, probabilities?: Record<string, number>): { runnerUp?: number } {
  if (!probabilities) return {}
  const project = map.nodes[chosenId]?.project
  let best = 0
  for (const o of options) {
    if (o.id === chosenId || o.id === CONTROL_NONE || o.id === CONTROL_BACK) continue
    if (project && map.nodes[o.id]?.project === project) continue
    best = Math.max(best, probabilities[o.key] ?? 0)
  }
  return { runnerUp: best }
}

/** The chosen option's project probability, when the answer has probabilities and other options share its project. */
export function placeConfidence(map: NavMap, options: Option[], chosenId: string, probabilities?: Record<string, number>): { placeConfidence?: number } {
  const project = map.nodes[chosenId]?.project
  if (!project || !probabilities) return {}
  const same = options.filter((o) => map.nodes[o.id]?.project === project)
  if (same.length < 2) return {}
  return { placeConfidence: same.reduce((sum, o) => sum + (probabilities[o.key] ?? 0), 0) }
}
export type Outcome = { result: 'action' | 'none' | 'error'; nodeId?: string; steps: Step[]; error?: string; totalMs: number }

export type NavigateOptions = {
  maxSteps?: number
  /** Retrieve-then-decide: rank every leaf for the utterance and offer the best at the root. */
  retriever?: Retriever
  /** Lowest retrieval score worth a root slot (a fuzzy name match scores 3 x its trigram Dice). */
  minScore?: number
  /** ... and at least this fraction of the best match's score, so weak matches don't crowd a strong one. */
  minRelative?: number
  /** Beam fallback: when the answer's confidence is below this and a menu is among the top 3, ask once more over their contents. */
  beamBelow?: number
  /** The screen (blocks.ts): what is on screen now, offered as the visible-now block. */
  screen?: Screen
  /** The blocks 1-3 of the previous request on this connection, so the boundary can cover the visible block when it is unchanged. */
  seen?: { prefix?: string }
}

/** The menu that holds the leaf, as a child of `menuId` (the group to expand), or null. */
function groupOf(map: NavMap, menuId: string, leafId: string): string | null {
  for (const c of map.nodes[menuId]?.children ?? []) {
    if (map.nodes[c]?.kind === 'menu' && leaves(map, c).includes(leafId)) return c
  }
  return null
}

/**
 * When the root answers "None", the retriever's plausible leaves that the root does not offer name the
 * group to open once (a project that only sits inside "All workspaces"). Null when there is none.
 */
export function plausibleGroup(map: NavMap, menuId: string, offered: string[], utterance: string, r: Retriever, minScore = 1.25, minRelative = 0.5): string | null {
  const ranked = r.rank(utterance, 8)
  const floor = Math.max(minScore, minRelative * (ranked[0]?.score ?? 0))
  for (const x of ranked) {
    if (x.score < floor) break
    if (offered.includes(x.id)) continue
    const group = groupOf(map, menuId, x.id)
    if (group) return group
  }
  return null
}

/** Retrieval shortcuts for the root: the best-ranked leaves not already there, in the free slots. */
export function withShortcuts(map: NavMap, utterance: string, r: Retriever, minScore = 1.25, minRelative = 0.5): { map: NavMap; shortcuts: string[] } {
  const max = map.budget?.maxOptions ?? DEFAULT_OPTIONS
  const root = map.nodes[map.rootId]
  const there = new Set(root.children ?? [])
  const free = max - 1 - there.size
  if (free <= 0) return { map, shortcuts: [] }
  const backOffered = there.has(BACK_ID)
  const ranked = r.rank(utterance, free + there.size)
  const floor = Math.max(minScore, minRelative * (ranked[0]?.score ?? 0))
  // "New chat in <project>" only when a new chat or session is asked for.
  const wantsNew = /\bnew\b/i.test(utterance)
  const shortcuts = ranked
    .filter((x) => x.score >= floor && !there.has(x.id) && !(backOffered && x.id === ORCA_BACK_CMD) && (wantsNew || !x.id.startsWith('new:')))
    .slice(0, free)
    .map((x) => x.id)
  if (!shortcuts.length) return { map, shortcuts }
  // The shortcuts join the root's per-turn tail; optionsFor puts the tail after the stable options.
  const kids = root.children ?? []
  return { map: { ...map, nodes: { ...map.nodes, [map.rootId]: { ...root, children: [...shortcuts, ...kids] } } }, shortcuts }
}

/** A one-off menu of the leaves inside the top options, best retrieval match first. */
function beamMenu(map: NavMap, ids: string[], utterance: string, room: number, r?: Retriever): NavNode {
  const pool: string[] = []
  for (const id of ids) {
    const n = map.nodes[id]
    if (!n) continue
    if (n.kind === 'action') pool.push(id)
    else pool.push(...leaves(map, id))
  }
  const unique = [...new Set(pool)]
  let ordered = unique
  if (r) {
    const score = new Map(r.rank(utterance, 100000).map((x) => [x.id, x.score]))
    ordered = [...unique].sort((a, b) => (score.get(b) ?? 0) - (score.get(a) ?? 0))
  }
  return { id: BEAM_ID, kind: 'menu', label: 'Best guesses', hint: 'the contents of the likeliest options', children: ordered.slice(0, room), source: 'live' }
}

/**
 * Walks the map from the root: ask, descend into a chosen menu, stop at an action, at "none", or
 * after maxSteps. "Back" goes up one level (and costs a step). With a retriever, the root also
 * offers the utterance's best-matching leaves; with beamBelow, one unsure answer is followed by a
 * question over the contents of the top three options.
 */
export async function navigate(
  map: NavMap,
  utterance: string,
  ask: (req: DecisionRequest) => Promise<DecisionResponse>,
  cfg: DecisionConfig,
  maxStepsOrOpts: number | NavigateOptions = 5
): Promise<Outcome> {
  const opts: NavigateOptions = typeof maxStepsOrOpts === 'number' ? { maxSteps: maxStepsOrOpts } : maxStepsOrOpts
  const maxSteps = opts.maxSteps ?? 5
  const t0 = performance.now()
  if (opts.retriever) map = withShortcuts(map, utterance, opts.retriever, opts.minScore, opts.minRelative).map
  const path = [map.rootId]
  const steps: Step[] = []
  let beamed = false
  let expanded = false
  try {
    while (steps.length < maxSteps) {
      const menu = path[path.length - 1]
      const options = optionsFor(map, menu, path.length - 1, opts.screen)
      // The blocks 1-3 of this request: the same as the last one's, the visible block counts as cached too.
      const prefix = JSON.stringify(options.filter((o) => o.block === 'root' || o.block === 'recent' || o.block === 'visible').map((o) => o.id))
      const visibleUnchanged = !!opts.seen && opts.seen.prefix === prefix
      if (opts.seen) opts.seen.prefix = prefix
      const res = await ask(buildRequest(cfg, utterance, map, path, options, visibleUnchanged))
      const ans = res.answers.next
      const key = ans?.choice
      const opt = options.find((o) => o.key === key)
      if (!opt) throw new Error(`unknown option ${key}`)
      const usage = (res.raw as { usage?: { input_tokens?: number; cached_input_tokens?: number } } | undefined)?.usage
      steps.push({ menu, options: options.length, choice: key, chosenId: opt.id, latencyMs: res.latencyMs, confidence: ans.confidence, inputTokens: usage?.input_tokens, cachedTokens: usage?.cached_input_tokens, ...placeConfidence(map, options, opt.id, ans.probabilities), ...runnerUpOf(map, options, opt.id, ans.probabilities) })
      if (opts.beamBelow !== undefined && !beamed && ans.probabilities && (ans.confidence ?? 1) < opts.beamBelow) {
        const top = Object.entries(ans.probabilities)
          .sort((a, b) => b[1] - a[1])
          .map(([k]) => options.find((o) => o.key === k)?.id)
          .filter((id): id is string => !!id && id !== CONTROL_NONE && id !== CONTROL_BACK)
          .slice(0, 3)
        if (top.some((id) => map.nodes[id]?.kind === 'menu')) {
          beamed = true
          const room = (map.budget?.maxOptions ?? DEFAULT_OPTIONS) - 2
          map = { ...map, nodes: { ...map.nodes, [BEAM_ID]: beamMenu(map, top, utterance, room, opts.retriever) } }
          path.push(BEAM_ID)
          continue
        }
      }
      if (opt.id === CONTROL_NONE) {
        // The root said none, but the retriever names a group that holds a plausible leaf: open it once.
        const group = !expanded && path.length === 1 && opts.retriever ? plausibleGroup(map, menu, options.map((o) => o.id), utterance, opts.retriever, opts.minScore, opts.minRelative) : null
        if (group) {
          expanded = true
          path.push(group)
          continue
        }
        return { result: 'none', steps, totalMs: performance.now() - t0 }
      }
      if (opt.id === CONTROL_BACK) {
        path.pop()
        continue
      }
      const node = map.nodes[opt.id]
      if (node.kind === 'action') return { result: 'action', nodeId: node.id, steps, totalMs: performance.now() - t0 }
      path.push(node.id)
    }
    return { result: 'none', steps, error: 'too many steps', totalMs: performance.now() - t0 }
  } catch (err) {
    return { result: 'error', steps, error: err instanceof Error ? err.message : String(err), totalMs: performance.now() - t0 }
  }
}
