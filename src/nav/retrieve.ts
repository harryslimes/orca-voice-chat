// Retrieve-then-decide: a cheap lexical ranking of every leaf for one utterance, so the likely
// targets can be offered at the root as direct options. No model and no dependencies: word
// overlap (BM25 over label and hint) plus fuzzy character-trigram matching of the spoken words,
// with spaces squeezed out, against each name ("snow storm light" ~ snowstorm-lite). The decision
// model still makes the choice; this only decides what it is shown.
import { leaves, type NavMap } from './map.ts'

const FILLER = new Set(
  'um uh uhm er erm ah like so yeah ok okay please can could you would i wanna want to go take me the a an of for and open switch show bring up jump navigate get let lets s it its that this one thing that s me my in on at is be please hey orca no wait just'.split(' ')
)
const NUMBERS: Record<string, string> = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15', sixteen: '16', twenty: '20', thirty: '30', point: ''
}

/** A light stem, so "pinned" finds "pin" and "workspaces" finds "workspace": -ing, -ed, -es, -s, then a doubled end. */
export function stem(w: string): string {
  if (w.length <= 4 || /\d/.test(w)) return w
  let x = w.replace(/(?:ing|ed)$/, '')
  if (x === w) x = w.replace(/(?:ss)$/, 'ss').replace(/([^s])s$/, '$1')
  if (x.length < 3) return w
  return /([bdfgklmnprt])\1$/.test(x) ? x.slice(0, -1) : x
}

export function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/([a-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([a-z])/g, '$1 $2')
    .split(/[^a-z0-9]+/)
    .map((w) => NUMBERS[w] ?? w)
    .filter(Boolean)
}

function trigrams(s: string): Set<string> {
  const t = new Set<string>()
  const x = `^${s}$`
  for (let i = 0; i + 3 <= x.length; i++) t.add(x.slice(i, i + 3))
  return t
}
function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let n = 0
  for (const g of a) if (b.has(g)) n++
  return (2 * n) / (a.size + b.size)
}

type Doc = { id: string; tokens: string[]; names: Set<string>[]; labelLength: number }

export type Retriever = { rank: (utterance: string, k: number) => { id: string; score: number }[] }

/** Builds the index once per map: every leaf's label and hint. */
export function retriever(map: NavMap): Retriever {
  const docs: Doc[] = []
  const df = new Map<string, number>()
  for (const id of leaves(map)) {
    const n = map.nodes[id]
    const tokens = words(`${n.label} ${n.hint ?? ''}`).map(stem)
    for (const t of new Set(tokens)) df.set(t, (df.get(t) ?? 0) + 1)
    // Names to match fuzzily: the label, and each "/"-separated or parenthesised part of it.
    const parts = new Set<string>([n.label, ...n.label.split(/[/():;]/)])
    // Squeezed with the same stems and fillers dropped as what was said: "pin to new chat" ~ "pinned new chat".
    const names = [...parts].map((p) => words(p).filter((w) => !FILLER.has(w)).map(stem).join('')).filter((p) => p.length >= 3).map(trigrams)
    docs.push({ id, tokens, names, labelLength: n.label.length })
  }
  const N = docs.length
  const avg = docs.reduce((a, d) => a + d.tokens.length, 0) / Math.max(1, N)
  const idf = (t: string): number => Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5))

  return {
    rank(utterance, k) {
      const said = words(utterance).filter((w) => !FILLER.has(w))
      const saidStems = said.map(stem)
      if (!said.length) return []
      // Every run of 1-5 spoken words, squeezed: "snow storm light" -> snowstormlight, snowstorm, ...
      const spans: Set<string>[] = []
      for (let i = 0; i < said.length; i++)
        for (let j = i + 1; j <= Math.min(said.length, i + 5); j++) {
          const s = saidStems.slice(i, j).join('')
          if (s.length >= 3) spans.push(trigrams(s))
        }
      const scored = docs.map((d) => {
        // BM25 with binary term frequency: "tundra" twice in "noble-tundra (feature/rapid-tundra)"
        // must not beat the project's main workspace "noble-tundra (master)".
        let bm = 0
        const has = new Set(d.tokens)
        for (const w of new Set(saidStems)) if (has.has(w)) bm += (idf(w) * 2.2) / (1 + 1.2 * (0.25 + 0.75 * (d.tokens.length / avg)))
        let fuzzy = 0
        for (const nm of d.names) for (const sp of spans) fuzzy = Math.max(fuzzy, dice(nm, sp))
        // Ties go to the shorter label: the plain project over one of its branches.
        return { id: d.id, score: fuzzy * 3 + bm / 4 - d.labelLength / 10000 }
      })
      return scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, k)
    }
  }
}
