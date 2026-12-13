// Generates eval/synthetic-300.json: a deterministic map of 300 projects (about 450 workspaces),
// a usage history, and 40 spoken-style cases with known targets. The catalog (built-in actions) is
// the live fixture's.
//   node --experimental-strip-types eval/synthetic.ts
import { readFileSync, writeFileSync } from 'node:fs'
import type { Snapshot, SnapWorkspace } from '../src/nav/map.ts'
import type { Catalog } from '../src/nav/catalog.ts'
import type { UsageStats } from '../src/nav/usage.ts'
import type { Case } from './cases.ts'

let seed = 300
const rand = (): number => {
  // mulberry32
  seed = (seed + 0x6d2b79f5) | 0
  let t = seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)]
const shuffle = <T>(xs: T[]): T[] => {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

const ADJ = 'amber quiet rapid silver hollow bright frozen crimson gentle lunar solar velvet brisk humble noble rustic misty polar golden iron coral cobalt scarlet ivory jade copper'.split(' ')
const NOUN = 'ledger harbor falcon orchard lantern canyon meadow beacon compass quarry atlas cipher glacier summit prism forge willow ember tundra delta comet raven otter maple cedar heron'.split(' ')
const TECH = 'sync api cli bot sdk ui lab kit db graph eval agent search index cache proxy relay viewer parser tracer'.split(' ')
// Most projects live under an org ("snomed/snowstorm"); research is big enough that its menu needs parts at 52.
const ORGS: [string, number][] = [
  ['research', 70], ['infra', 34], ['voice', 26], ['web', 24], ['data', 22], ['agents', 20], ['tools', 18],
  ['mobile', 14], ['games', 12], ['docs', 10], ['medical', 10], ['video', 8], ['finance', 6], ['', 26]
]

const usedNames = new Set<string>()
function projectName(): string {
  for (;;) {
    const r = rand()
    const n = r < 0.45 ? `${pick(ADJ)}-${pick(NOUN)}` : r < 0.8 ? `${pick(NOUN)}-${pick(TECH)}` : `${pick(ADJ)}-${pick(NOUN)}-${pick(TECH)}`
    if (!usedNames.has(n)) {
      usedNames.add(n)
      return n
    }
  }
}

const fixture = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const NOW = Date.UTC(2026, 11, 13, 9, 0, 0)
const DAY = 24 * 3600 * 1000

const projects: { id: string; name: string }[] = []
const workspaces: SnapWorkspace[] = []
let pi = 0
for (const [org, count] of ORGS) {
  for (let i = 0; i < count; i++) {
    let base = projectName()
    // Near-duplicates, as in real lists: snowstorm and snowstorm-lite.
    if (i > 0 && rand() < 0.08) {
      const prev = projects[projects.length - 1].name.split('/').pop()!
      base = `${prev}-${pick(['lite', 'v2', 'old', 'next'])}`
      usedNames.add(base)
    }
    const name = org ? `${org}/${base}` : base
    const id = `p${String(pi++).padStart(3, '0')}`
    projects.push({ id, name })
    const main = rand() < 0.7 ? 'main' : 'master'
    const recentDays = rand() < 0.1 ? rand() * 5 : 10 + rand() * 200
    workspaces.push({ id: `${id}::main`, name: main, kind: 'worktree', project: name, projectId: id, path: `/src/${name}`, branch: main, lastActivityAt: NOW - recentDays * DAY, state: 'inactive' })
    if (rand() < 0.3) {
      const extra = 1 + Math.floor(rand() * 3)
      for (let k = 0; k < extra; k++) {
        const br = `${pick(['feat', 'fix', 'feature'])}/${pick(ADJ)}-${pick(NOUN)}`
        if (workspaces.some((w) => w.projectId === id && w.name === br)) continue
        workspaces.push({ id: `${id}::${k}`, name: br, kind: 'worktree', project: name, projectId: id, path: `/src/${name}-${k}`, branch: br, lastActivityAt: NOW - (1 + rand() * 60) * DAY, state: 'inactive' })
      }
    }
  }
}

const focusedWs = workspaces[5]
const snapshot: Snapshot = {
  orcaVersion: 'synthetic-1',
  projects,
  workspaces,
  focused: { workspaceId: focusedWs.id, displayName: `${focusedWs.project} (${focusedWs.name})`, terminals: [{ id: 't1', title: 'dev server' }, { id: 't2', title: 'tests' }] },
  chats: shuffle(workspaces)
    .slice(0, 6)
    .map((w, i) => ({ workspaceId: w.id, sessionId: `chat${i}`, label: ['Fix flaky tests', 'Refactor the parser', 'Release notes', 'Debug memory leak', 'Write the README', 'Plan the migration'][i] }))
}

// Usage: a Zipf-like history over 40 workspaces and the built-in actions, recorded over the last weeks.
const wsLeaves = shuffle(workspaces.map((w) => `ws:${w.id}`))
const frequent = wsLeaves.slice(0, 40)
const usage: UsageStats = { v: 1, counts: {} }
frequent.forEach((id, r) => (usage.counts[id] = { n: 30 / (r + 1), t: NOW }))
for (const [i, a] of fixture.catalog.actions.entries()) usage.counts[`cmd:${a.action}`] = { n: 6 / (i + 1), t: NOW }

// Spoken forms: no punctuation, digits as words, some homophones, fillers.
const SAY: Record<string, string> = { lite: 'light', sync: 'sink', ui: 'u i', cli: 'c l i', sdk: 's d k', db: 'd b', api: 'a p i', v2: 'v two', kit: 'kit', eval: 'e val' }
function spoken(name: string): string {
  const words = name.split(/[-_/]+/).map((w) => (rand() < 0.7 ? SAY[w] ?? w : w))
  return words.join(' ')
}
const LEAD = ['go to the', 'um take me to', 'open the', 'switch to', 'uh open', 'go to', 'can you open the']
const TAIL = ['', '', ' project', ' workspace', ' one']
const byId = new Map(workspaces.map((w) => [`ws:${w.id}`, w]))

function wsCase(id: string): Case {
  const w = byId.get(id)!
  const base = w.project!.includes('/') ? w.project!.split('/')[1] : w.project!
  const branchy = !/^(main|master)$/.test(w.name)
  const said = branchy ? `${pick(LEAD)} ${spoken(w.name.split('/')[1])} branch of ${spoken(base)}` : `${pick(LEAD)} ${spoken(base)}${pick(TAIL)}`
  return { said, expect: { ws: { project: w.project!, name: w.name } } }
}

const rareIds = shuffle(wsLeaves.slice(40))
const cases: Case[] = [
  ...frequent.slice(0, 16).map(wsCase),
  ...rareIds.slice(0, 14).map(wsCase),
  ...(JSON.parse(readFileSync(new URL('./utterances.json', import.meta.url), 'utf8')) as Case[]).filter((c) => c.expect.cmd).slice(0, 5),
  { said: "what's the weather like tomorrow", expect: { none: true } },
  { said: 'so yeah I think that is fine thanks', expect: { none: true } },
  { said: 'um tell me a joke', expect: { none: true } },
  { said: `go to the ${spoken(`${pick(ADJ)}-zeppelin`)} project`, expect: { none: true } },
  { said: `open ${spoken(`${pick(NOUN)}-turbine`)}`, expect: { none: true } }
]

writeFileSync(
  new URL('./synthetic-300.json', import.meta.url),
  JSON.stringify({ name: 'synthetic-300', note: 'Generated by eval/synthetic.ts; do not edit.', snapshot, catalog: fixture.catalog, usage, cases }, null, 1)
)
console.log(`${projects.length} projects, ${workspaces.length} workspaces, ${cases.length} cases`)
