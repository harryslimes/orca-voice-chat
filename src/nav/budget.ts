// Budgeted collapse: turn the fully expanded tree of places into menus that each fit the decision
// model's option budget, keeping frequent targets shallow. See NAVMAP-BUDGET.md.
//
// Start with every leaf visible in one menu. While the menu has more options than it has room for,
// collapse the group (a project, an org, "Chats", "Views and panels", ...) that loses the least
// usage per slot it frees: cost = total weight of its leaves (each will need one more step),
// freed = options it showed - 1. Then re-expand any collapsed group that fits in the slots left.
// The same rule runs inside every collapsed group, with that menu's own room.
import type { NavNode } from './map.ts'

/** A natural grouping of leaves. Items are leaf node ids or sub-groups. */
export type Group = { id: string; label: string; hint?: string; items: (string | Group)[]; source: NavNode['source']; /** Parts only: the first and last entry's names. */ range?: [string, string] }

type Ctx = { weight: (leafId: string) => number; label: (leafId: string) => string }

export function leavesOf(g: Group, out = new Set<string>()): Set<string> {
  for (const it of g.items) {
    if (typeof it === 'string') out.add(it)
    else leavesOf(it, out)
  }
  return out
}

const groupWeight = (g: Group, ctx: Ctx): number => {
  let s = 0
  for (const id of leavesOf(g)) s += ctx.weight(id)
  return s
}

/**
 * Prepares a group tree: drops empty groups, replaces a group of one item by that item, and splits
 * any group with more items than `room` into alphabetical parts ("All workspaces: alpha to delta"),
 * so that every group can become a menu that fits.
 */
export function normalize(g: Group, room: number, ctx: Ctx, keepSingles = false): Group {
  const items: (string | Group)[] = []
  for (const it of g.items) {
    if (typeof it === 'string') {
      items.push(it)
      continue
    }
    const n = normalize(it, room, ctx, keepSingles)
    if (n.items.length === 0) continue
    items.push(n.items.length === 1 && !keepSingles ? n.items[0] : n)
  }
  let out: Group = { ...g, items }
  while (out.items.length > room) out = splitParts(out, room, ctx)
  return out
}

function labelOf(it: string | Group, ctx: Ctx): string {
  if (typeof it === 'string') return ctx.label(it)
  return it.range ? it.range[0] : it.label
}
function idOf(it: string | Group): string {
  return typeof it === 'string' ? it : it.id
}

function splitParts(g: Group, room: number, ctx: Ctx): Group {
  const sorted = [...g.items].sort((a, b) => labelOf(a, ctx).localeCompare(labelOf(b, ctx), 'en', { sensitivity: 'base' }))
  // Parts of at most `room`; if there are more parts than `room`, the caller splits again.
  const per = Math.ceil(sorted.length / Math.ceil(sorted.length / room))
  const base = g.label.replace(/: .* to .*$/, '')
  const items: Group[] = []
  for (let i = 0; i < sorted.length; i += per) {
    const slice = sorted.slice(i, i + per)
    const head = slice[0]
    const tail = slice[slice.length - 1]
    const first = typeof head !== 'string' && head.range ? head.range[0] : labelOf(head, ctx)
    const last = typeof tail !== 'string' && tail.range ? tail.range[1] : labelOf(tail, ctx)
    // Stable id: the parent's plus the first item's id, not the page number.
    items.push({ id: `part:${g.id}:${idOf(head)}`, label: `${base}: ${first} to ${last}`, hint: `part of ${base}`, items: slice, source: g.source, range: [first, last] })
  }
  return { ...g, items }
}

/** What a menu for `g` shows when the groups in `collapsed` are single options: unique leaf ids and collapsed groups. */
function frontier(g: Group, collapsed: Set<Group>, out: (string | Group)[] = [], seen = new Set<string>()): (string | Group)[] {
  for (const it of g.items) {
    if (typeof it === 'string') {
      if (!seen.has(it)) {
        seen.add(it)
        out.push(it)
      }
    } else if (collapsed.has(it)) {
      if (!seen.has(it.id)) {
        seen.add(it.id)
        out.push(it)
      }
    } else frontier(it, collapsed, out, seen)
  }
  return out
}

/** Groups strictly inside `g` that are open (not collapsed and not inside a collapsed group). */
function openGroups(g: Group, collapsed: Set<Group>, out: Group[] = []): Group[] {
  for (const it of g.items) {
    if (typeof it === 'string' || collapsed.has(it)) continue
    out.push(it)
    openGroups(it, collapsed, out)
  }
  return out
}

/** Which groups inside `g` to collapse so that its menu shows at most `room` options. */
export function chooseCollapsed(g: Group, room: number, ctx: Ctx): Set<Group> {
  const collapsed = new Set<Group>()
  const weights = new Map<Group, number>()
  const W = (x: Group): number => {
    let w = weights.get(x)
    if (w === undefined) weights.set(x, (w = groupWeight(x, ctx)))
    return w
  }
  // Greedy collapse: lowest lost usage per freed slot first.
  for (let shown = frontier(g, collapsed).length; shown > room; ) {
    let best: { grp: Group; ratio: number; freed: number } | null = null
    for (const c of openGroups(g, collapsed)) {
      const freed = frontier(c, collapsed).length - 1
      if (freed <= 0) continue
      const ratio = W(c) / freed
      if (!best || ratio < best.ratio - 1e-12 || (Math.abs(ratio - best.ratio) <= 1e-12 && freed > best.freed)) best = { grp: c, ratio, freed }
    }
    if (!best) break // only leaves left: normalize() guarantees this fits
    collapsed.add(best.grp)
    // A group inside a newly collapsed one is decided again by the recursion inside it.
    for (const inner of openGroups(best.grp, new Set())) collapsed.delete(inner)
    shown = frontier(g, collapsed).length
  }
  // Re-expand: greedy overshoots, so open the most valuable collapsed groups that still fit.
  for (let changed = true; changed; ) {
    changed = false
    const shown = frontier(g, collapsed).length
    const top = frontier(g, collapsed).filter((x): x is Group => typeof x !== 'string')
    top.sort((a, b) => W(b) / Math.max(1, frontier(b, new Set()).length - 1) - W(a) / Math.max(1, frontier(a, new Set()).length - 1))
    for (const c of top) {
      const trial = new Set(collapsed)
      trial.delete(c)
      // Its own sub-groups start collapsed: open one level at a time.
      for (const it of c.items) if (typeof it !== 'string') trial.add(it)
      if (frontier(g, trial).length <= room && frontier(g, trial).length > shown) {
        collapsed.clear()
        for (const x of trial) collapsed.add(x)
        changed = true
        break
      }
    }
  }
  return collapsed
}

export type Emitted = { nodes: NavNode[]; rootChildren: string[] }

/**
 * Emits menu nodes for `g` (as the menu `g.id`) and every collapsed group under it, each fitted to
 * `room(depth)`. Children are in name order, not by usage: usage decides what is shown (collapse),
 * not where. A fixed order keeps the decision server's prompt cache valid from turn to turn; since
 * the server's labels no longer depend on position (NAVMAP-BUDGET.md, "Label case"), nothing is lost.
 */
export function emit(g: Group, room: (depth: number) => number, ctx: Ctx, depth = 0, nodes: NavNode[] = [], pureRoot = false): string[] {
  // A pure root (evaluation only): every group of the root collapsed, so it holds groups and no leaves.
  const collapsed = depth === 0 && pureRoot ? new Set(g.items.filter((x): x is Group => typeof x !== 'string')) : chooseCollapsed(g, room(depth), ctx)
  const shown = frontier(g, collapsed)
  const ordered = [...shown].sort((a, b) => labelOf(a, ctx).localeCompare(labelOf(b, ctx), 'en', { sensitivity: 'base' }) || idOf(a).localeCompare(idOf(b)))
  for (const x of ordered) {
    if (typeof x === 'string') continue
    const children = emit(x, room, ctx, depth + 1, nodes, pureRoot)
    nodes.push({ id: x.id, kind: 'menu', label: x.label, hint: x.hint, children, source: x.source })
  }
  return ordered.map(idOf)
}
