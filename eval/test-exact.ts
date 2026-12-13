// Unit checks for exact names (src/exact.ts), the project leaf's workspace and "New chat in <project>" (src/map.ts).
//   node --experimental-strip-types eval/test-exact.ts
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { buildMap, bestWorkspace, type Snapshot } from '../src/nav/map.ts'
import { exactLeaf, leadingPanelCommand } from '../src/nav/exact.ts'
import { withShortcuts } from '../src/nav/decide.ts'
import { retriever } from '../src/nav/retrieve.ts'
import type { Catalog } from '../src/nav/catalog.ts'

const fx = JSON.parse(readFileSync(new URL('./fixture-1.11.json', import.meta.url), 'utf8')) as { snapshot: Snapshot; catalog: Catalog }
const map = buildMap(fx.snapshot, fx.catalog, { maxOptions: 52, now: 0 })
const exact = (u: string) => {
  const id = exactLeaf(map, u)
  return id ? map.nodes[id].label : null
}

// The owner's live test (2026-12-13): each names one place exactly.
assert.equal(exact('Open chat UI.'), 'Chat UI settings')
assert.equal(exact('Open chat user interface.'), 'Chat UI settings')
assert.equal(exact('Open Project View.'), 'Workspaces')
assert.equal(exact('open workspaces.'), 'Workspaces')
assert.equal(exact('Open Workspaces menu.'), 'Workspaces')
assert.equal(exact('Open activity.'), 'Activity')
assert.equal(exact('Open Settings.'), 'Settings')
assert.equal(exact('Open appearance.'), 'Appearance settings')
assert.equal(exact('open the voice settings'), 'Voice settings')
assert.equal(exact('open tools/picopedia'), 'Project tools/picopedia')
// Not exact: a word that names several things, a sentence, an action that is not a move.
assert.equal(exact('open the terminal'), null, 'Terminal settings is not "the terminal"')
assert.equal(exact('open voice'), null)
assert.equal(exact('Pinned to new chat in Governor Desk.'), null)
assert.equal(exact('close this tab'), null)
assert.equal(exact('open a new session in tools/picopedia'), null)

// The views and Settings are root options in every map.
for (const v of ['app.settings', 'view.workspaces', 'view.activity', 'view.tasks', 'view.plugins']) assert.ok(map.nodes.root.children!.includes(`cmd:${v}`), v)

// A project leaf opens its live workspace: one with a chat, else the most recent. Never project.open.
const pico = fx.snapshot.projects.find((p) => p.name === 'tools/picopedia')!
const leaf = map.nodes[`proj:${pico.id}`]
assert.equal(leaf.action?.type, 'workspace.open', 'not project.open')
assert.ok(leaf.action?.type === 'workspace.open' && leaf.action.workspaceId.endsWith('/nudibranch'), 'the workspace with the chat, not the newer master')
const w = (id: string, t: number) => ({ id, name: id, kind: 'worktree' as const, path: id, branch: null, lastActivityAt: t })
assert.equal(bestWorkspace([w('a', 1), w('b', 2)], new Set()).id, 'b', 'no chat: the most recent')
assert.equal(bestWorkspace([w('a', 1), w('b', 2)], new Set(['a'])).id, 'a', 'a chat wins')

// "New chat in <project>": a separate leaf, starting an agent in that workspace; a root shortcut only when "new" is said.
const fresh = map.nodes[`new:${pico.id}`]
assert.equal(fresh.label, 'New chat in tools/picopedia')
assert.equal(fresh.action?.type, 'agent.launch')
const r = retriever(map)
assert.ok(withShortcuts(map, 'open a new session in tools/picopedia', r).shortcuts.includes(`new:${pico.id}`))
assert.ok(!withShortcuts(map, 'open tools/picopedia', r).shortcuts.some((id) => id.startsWith('new:')))

// A Voice panel control said with the chat's name after it ("Pin to <chat>").
const panel = (u: string) => {
  const id = leadingPanelCommand(map, u)
  return id ? id.replace(/^.*voice-chat\./, '') : null
}
assert.equal(panel('Pinned to new chat in Governor Desk.'), 'pinOn')
assert.equal(panel('pin to new chat'), 'pinOn')
assert.equal(panel('mute speech please'), 'muteSpeech')
assert.equal(panel('Open the Governor desk workspace'), null)
assert.equal(panel('new chat in tools/picopedia'), null)

console.log('exact names, project leaves and new chats: ok')
