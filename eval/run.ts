// Offline evaluation: messy utterances against a map built from a live capture (eval/fixture.json,
// written by `orca plugin dev request . nav.inputs`). Decides only; navigates nothing.
//
//   node --experimental-strip-types eval/run.ts --model deepseek-v4-flash --variant nested \
//        [--extra '{"thinking":{"type":"disabled"}}'] [--url http://localhost:4000/v1] [--protocol openai-json]
//
// Budgeted maps (NAVMAP-BUDGET.md): --variant budget [--budget 52] [--slots 16] [--retrieve] [--beam 0.5]
//   [--fixture eval/synthetic-300.json]  (a fixture with its own `cases` and `usage`)
// Flat menus (map-flat.ts): --style flat [--budget 52|100|150|255]; retrieval is always on for a flat list.
//
// The API key comes from $LITELLM_MASTER_KEY, else the LITELLM_MASTER_KEY= line of $KEY_FILE.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { decide, navigate, type DecisionConfig, type Outcome } from '../src/nav/decide.ts'
import type { Screen } from '../src/nav/blocks.ts'
import { buildMap, leaves, withAnswer, type NavMap, type Snapshot, type Trial } from '../src/nav/map.ts'
import { offerBack, type NavHistory, type Place } from '../src/nav/history.ts'
import { preAnswer } from '../src/nav/shortcut.ts'
import { wordsFirst } from '../src/nav/host-actions.ts'
import { retriever } from '../src/nav/retrieve.ts'
import { routeMap, type Category } from '../src/nav/route.ts'
import type { UsageStats } from '../src/nav/usage.ts'
import type { Catalog } from '../src/nav/catalog.ts'
import { acceptedIdsFor, expectedIdFor, type Case, type Expect } from './cases.ts'
import { asksFirst } from '../src/nav/turn.ts'
import { CONFIRM_BELOW_DEFAULT } from '../src/nav/confirm.ts'
import { riskOf } from '../src/nav/risk.ts'

const arg = (name: string, fallback = ''): string => {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : fallback
}

const fixtureFile = arg('fixture', new URL('./fixture.json', import.meta.url).pathname)
const fixture = JSON.parse(readFileSync(fixtureFile, 'utf8')) as { name?: string; snapshot: Snapshot; catalog: Catalog; cases?: Case[]; usage?: UsageStats; history?: { places: Place[] } }
const cases = fixture.cases ?? (JSON.parse(readFileSync(new URL('./utterances.json', import.meta.url), 'utf8')) as Case[])
const fixtureName = fixture.name ?? 'fixture'
/** "Now" for the weights: the fixture's last activity, so recency means the same on every run. */
const fixtureNow = Math.max(0, ...fixture.snapshot.workspaces.map((w) => w.lastActivityAt ?? 0), ...Object.values(fixture.usage?.counts ?? {}).map((c) => c.t))
const expectedId = (e: Expect, pending?: Case['pending']): string | null => expectedIdFor(fixture.snapshot, e, pending)

/** Every action straight under the root: one question, if it fits in 255 + "none". */
function flatten(map: NavMap): NavMap {
  const all = leaves(map)
  if (all.length > 255) throw new Error(`flat map needs ${all.length} options`)
  return { ...map, nodes: { ...map.nodes, root: { ...map.nodes.root, children: all } } }
}

/** The evaluation knobs (map-types.ts Trial): --explicit-labels, --explicit-none, --fill, --pure-root. */
const trial: Trial = { explicitLabels: process.argv.includes('--explicit-labels'), explicitNone: process.argv.includes('--explicit-none'), fill: process.argv.includes('--fill'), pureRoot: process.argv.includes('--pure-root') }

function mapFor(variant: string): NavMap {
  if (arg('style') === 'flat') return buildMap(fixture.snapshot, fixture.catalog, { strategy: 'flat', maxOptions: Number(arg('budget', '52')), usage: fixture.usage, now: fixtureNow, trial })
  if (variant === 'flat') return flatten(buildMap(fixture.snapshot, fixture.catalog, { strategy: 'legacy', now: 0 }))
  if (variant === 'nested16') return buildMap(fixture.snapshot, fixture.catalog, { strategy: 'legacy', maxOptions: 16, now: 0 })
  if (variant === 'nested') return buildMap(fixture.snapshot, fixture.catalog, { strategy: 'legacy', now: 0 })
  return buildMap(fixture.snapshot, fixture.catalog, {
    maxOptions: Number(arg('budget', '52')),
    retrievalSlots: arg('slots') ? Number(arg('slots')) : process.argv.includes('--retrieve') ? undefined : 0,
    pins: arg('pins') ? Number(arg('pins')) : undefined,
    recentMax: arg('recent-max') ? Number(arg('recent-max')) : undefined,
    usage: fixture.usage,
    now: fixtureNow,
    trial
  })
}

function cacheOf(steps: { inputTokens?: number; cachedTokens?: number }[]): { inputTokens: number; cachedTokens: number; hitPct: number | null } {
  const reported = steps.filter((s) => s.inputTokens !== undefined)
  const input = reported.reduce((a, s) => a + (s.inputTokens ?? 0), 0)
  const cached = reported.reduce((a, s) => a + (s.cachedTokens ?? 0), 0)
  return { inputTokens: input, cachedTokens: cached, hitPct: input ? Math.round((1000 * cached) / input) / 10 : null }
}

const pct = (xs: number[], p: number): number => {
  if (!xs.length) return 0
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]
}

async function main(): Promise<void> {
  const variant = arg('style') === 'flat' ? 'flat' : arg('variant', 'nested')
  const key =
    process.env.LITELLM_MASTER_KEY ||
    (process.env.KEY_FILE ? readFileSync(process.env.KEY_FILE, 'utf8').split('\n').find((l) => l.startsWith('LITELLM_MASTER_KEY='))?.split('=').slice(1).join('=').trim().replace(/^["']|["']$/g, '') : undefined)
  const cfg: DecisionConfig = {
    protocol: (arg('protocol', 'openai-json') as DecisionConfig['protocol']),
    url: arg('url', 'http://localhost:4000/v1'),
    model: arg('model', 'deepseek-v4-flash'),
    apiKey: key,
    timeoutMs: 60000,
    extraBody: arg('extra') ? (JSON.parse(arg('extra')) as Record<string, unknown>) : undefined
  }
  const map = mapFor(variant)
  // --route: two-stage routing (route.ts): the lexical retriever picks a category, the flat decision is over its list.
  const route = process.argv.includes('--route')
  const index = process.argv.includes('--retrieve') || map.style === 'flat' ? retriever(map) : undefined
  let maxMenu = 0
  for (const n of Object.values(map.nodes)) if (n.kind === 'menu') maxMenu = Math.max(maxMenu, (n.children?.length ?? 0) + (n.id === map.rootId ? 1 : 2))
  const rows: { said: string; expected: string | null; got: string | null; ok: boolean; asks: boolean; outcome: Outcome; category?: Category | 'general'; routeMs?: number }[] = []
  const queue = cases.map((c, i) => ({ c, i }))
  const concurrency = Number(arg('concurrency', '4'))
  const results: typeof rows = new Array(cases.length)
  // What is on screen: a case's own screen (the Settings window, a view), else the fixture's focused workspace with its tabs.
  const focusedTabs = fixture.snapshot.tabs?.filter((t) => t.workspaceId === fixture.snapshot.focused?.workspaceId)
  const defaultScreen: Screen | undefined = focusedTabs ? { view: 'terminal', focusedWorkspaceId: fixture.snapshot.focused?.workspaceId ?? null, tabIds: focusedTabs.map((t) => t.tabId) } : undefined
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      // One connection per slot: its requests come in order, so the boundary covers the visible block when it is unchanged.
      const seen: { prefix?: string } = {}
      for (let job = queue.shift(); job; job = queue.shift()) {
        const expected = expectedId(job.c.expect, job.c.pending)
        // A case with a pending prompt: the focused chat waits on it, as voice-nav.go sees it.
        // A case with a history: the root offers Go back to the place its stack gives (history.ts).
        const stack: NavHistory | null = job.c.history && fixture.history ? { v: 1, places: fixture.history.places, pos: job.c.history.pos, backAt: null } : null
        const withBack = stack ? offerBack(map, stack, 0) : map
        const m = job.c.pending ? withAnswer(withBack, job.c.pending.chat, job.c.pending.orcaSessionId, job.c.pending.prompt) : withBack
        // What voice-nav answers before asking the model (turn.ts): a history command, a home chat or a new chat, or a place named exactly.
        // Test 4: a host action, voice-nav's panel or a missing sidebar command, by the words, before any place;
        // the fixture's host has every method (Orca Dev feat/test4-host).
        const words = wordsFirst(m, job.c.said, () => true)
        const pa = words ? { nodeId: 'node' in words ? words.node.id : null, choose: false, history: undefined } : preAnswer(m, job.c.said)
        const screen = job.c.screen ? { ...job.c.screen, focusedWorkspaceId: fixture.snapshot.focused?.workspaceId ?? null, tabIds: focusedTabs?.map((t) => t.tabId) } : defaultScreen
        // Route first (two-stage): the lexical stage picks the category, its list is what the decision sees (no retriever then).
        const routed = route && index && !(words || (pa && (pa.nodeId || pa.choose))) ? routeMap(m, job.c.said, index) : null
        const outcome: Outcome = words && 'cannot' in words ? { result: 'none', steps: [], totalMs: 0 } : pa && (pa.nodeId || pa.choose) ? { result: pa.nodeId ? 'action' : 'none', nodeId: pa.nodeId ?? undefined, steps: [], totalMs: 0 } : await navigate(routed ? routed.map : m, job.c.said, (req) => decide(cfg, req), cfg, {
          retriever: route ? undefined : index,
          beamBelow: arg('beam') ? Number(arg('beam')) : undefined,
          screen: arg('no-screen') ? undefined : screen,
          seen
        })
        const got = outcome.result === 'action' ? outcome.nodeId ?? null : null
        const wantsChoice = !!job.c.expect.choose
        const stepsOk = job.c.expect.steps === undefined || pa?.history?.steps === job.c.expect.steps
        const ok = outcome.result !== 'error' && stepsOk && (wantsChoice ? !!pa?.choose : acceptedIdsFor(fixture.snapshot, job.c.expect, job.c.pending).includes(got))
        // Whether voice-nav would ask first ("Did you mean ...?") rather than go in one turn (turn.ts).
        const act = got ? (m.nodes[got]?.action ?? (words && 'node' in words ? words.node.action : undefined)) : undefined
        const risk = act ? riskOf(act).risk : undefined
        const asks = !!act && risk !== undefined && asksFirst(outcome.steps, risk, CONFIRM_BELOW_DEFAULT)
        if (routed) outcome.totalMs += routed.ms
        results[job.i] = { said: job.c.said, expected, got, ok, asks, outcome, category: routed?.category, routeMs: routed?.ms }
      }
    })
  )
  rows.push(...results)
  const steps = rows.flatMap((r) => r.outcome.steps.map((s) => s.latencyMs))
  const totals = rows.map((r) => r.outcome.totalMs)
  const modelTotals = rows.filter((r) => r.outcome.steps.length > 0).map((r) => r.outcome.totalMs)
  const routed = rows.filter((r) => r.routeMs !== undefined)
  const summary = {
    model: cfg.model,
    variant,
    fixture: fixtureName,
    budget: map.budget ?? null,
    retrieve: !!index,
    beam: arg('beam') ? Number(arg('beam')) : null,
    maxMenuOptions: maxMenu,
    extra: cfg.extraBody ?? null,
    cases: rows.length,
    correct: rows.filter((r) => r.ok).length,
    accuracy: rows.filter((r) => r.ok).length / rows.length,
    /** Right picks that would go in one turn: voice-nav does not ask "Did you mean ...?" first. */
    correctOneTurn: rows.filter((r) => r.ok && !r.asks).length,
    errors: rows.filter((r) => r.outcome.result === 'error').length,
    meanSteps: rows.reduce((a, r) => a + r.outcome.steps.length, 0) / rows.length,
    meanStepsCorrect: rows.filter((r) => r.ok).reduce((a, r) => a + r.outcome.steps.length, 0) / Math.max(1, rows.filter((r) => r.ok).length),
    maxStepOptions: Math.max(...rows.flatMap((r) => r.outcome.steps.map((s) => s.options))),
    rootOptions: map.nodes.root.children!.length + 1,
    /** Recent workspaces and projects in the root's first menu (the recent block, map.ts). */
    recentSlots: map.recent?.length ?? 0,
    stepMs: { p50: Math.round(pct(steps, 50)), p90: Math.round(pct(steps, 90)), p95: Math.round(pct(steps, 95)), mean: Math.round(steps.reduce((a, b) => a + b, 0) / (steps.length || 1)) },
    /** The menu style the map was built in (nested or flat), and how many decision steps a command took on average. */
    style: map.style ?? 'nested',
    stepsPerCommand: rows.length ? rows.reduce((a, r) => a + r.outcome.steps.length, 0) / rows.length : 0,
    utteranceMs: { p50: Math.round(pct(totals, 50)), p90: Math.round(pct(totals, 90)), p95: Math.round(pct(totals, 95)) },
    /** Commands that reached the decision model (not answered by a name or a history word first): their end-to-end time, p50 and p95, stage one included. */
    modelCommands: { count: modelTotals.length, totalMs: { p50: Math.round(pct(modelTotals, 50)), p95: Math.round(pct(modelTotals, 95)) } },
    /** Route only: the first stage's time (ms, p50/p95), over the commands it routed. */
    routeMs: route ? { p50: +pct(routed.map((r) => r.routeMs ?? 0), 50).toFixed(2), p95: +pct(routed.map((r) => r.routeMs ?? 0), 95).toFixed(2) } : null,
    routes: route ? Object.fromEntries(rows.reduce((m, r) => m.set(r.category ?? 'none', (m.get(r.category ?? 'none') ?? 0) + 1), new Map<string, number>())) : null,
    /** The server's prompt-cache use over every question (usage.cached_input_tokens / input_tokens), when it reports them. */
    cache: cacheOf(rows.flatMap((r) => r.outcome.steps))
  }
  mkdirSync(new URL('./results/', import.meta.url), { recursive: true })
  const tag = `${fixtureName === 'fixture' ? '' : `${fixtureName}-`}${cfg.model.replace(/[^a-z0-9.-]/gi, '_')}-${variant}${arg('tag') ? `-${arg('tag')}` : ''}`
  const label = (id: string | null) => (id ? (map.nodes[id]?.label ?? id) : 'none')
  writeFileSync(
    new URL(`./results/${tag}.json`, import.meta.url),
    JSON.stringify(
      {
        summary,
        rows: rows.map((r) => ({
          said: r.said,
          expected: label(r.expected),
          got: label(r.got),
          ok: r.ok,
          asks: r.asks,
          category: r.category,
          routeMs: r.routeMs === undefined ? undefined : +r.routeMs.toFixed(2),
          totalMs: Math.round(r.outcome.totalMs),
          result: r.outcome.result,
          error: r.outcome.error,
          path: r.outcome.steps.map((s) => `${s.chosenId} (${s.options} opts${s.confidence !== undefined ? `, p=${s.confidence.toFixed(2)}` : ''}, ${Math.round(s.latencyMs)} ms)`)
        }))
      },
      null,
      1
    )
  )
  console.log(JSON.stringify(summary))
  for (const r of rows) if (!r.ok) console.log(`  MISS "${r.said}": expected ${label(r.expected)}, got ${label(r.got)}${r.outcome.error ? ` (${r.outcome.error})` : ''}`)
}

void main()
