// Walking the navigation map with the decision model: one question per menu, retrieval shortcuts at
// the root, a beam over the top menus when unsure. The request and the transport are in decide-client.ts.
import { CONTROL_BACK, CONTROL_NONE, DEFAULT_OPTIONS, leaves, type NavMap, type NavNode } from './map.ts'
import type { Retriever } from './retrieve.ts'
import { BACK_ID, ORCA_BACK_CMD } from './history.ts'
import { BEAM_ID, type Screen } from './blocks.ts'
import { buildRequest, decide, optionsFor, type DecisionConfig, type DecisionRequest, type DecisionResponse, type Option } from './decide-client.ts'
export * from './decide-client.ts'
export { ANSWER_MENU_ID, BEAM_ID, type Block, type Screen } from './blocks.ts'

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

/** A flat list's retrieval floor: any positive score (a match on some letters of a name). */
const FLAT_FLOOR = 1e-9

/** Retrieval shortcuts for the root: the best-ranked leaves not already there, in the free slots. */
export function withShortcuts(map: NavMap, utterance: string, r: Retriever, minScore = 1.25, minRelative = 0.5): { map: NavMap; shortcuts: string[] } {
  const max = map.budget?.maxOptions ?? DEFAULT_OPTIONS
  const root = map.nodes[map.rootId]
  const there = new Set(root.children ?? [])
  const free = max - 1 - there.size
  if (free <= 0) return { map, shortcuts: [] }
  const backOffered = there.has(BACK_ID)
  const ranked = r.rank(utterance, free + there.size)
  // A flat list fills its free slots with the best matches that match at all (score above zero); the nested root keeps a floor.
  const floor = map.style === 'flat' ? (map.trial?.fill ? -Infinity : FLAT_FLOOR) : Math.max(minScore, minRelative * (ranked[0]?.score ?? 0))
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
