// The expected target of an eval case, as a map node id (null: "None of these").
import type { NavPrompt, Snapshot } from '../src/nav/map.ts'
import { BACK_ID } from '../src/nav/history.ts'
import { FORWARD_ID } from '../src/nav/steps.ts'

export type Expect = {
  cmd?: string
  ws?: { project?: string; name?: string }
  chat?: string
  none?: boolean
  /** Host API 1.11: a focused-workspace tab, by its label. */
  tab?: string
  /** Host API 1.11: a project (its name), opened with project.open. */
  proj?: string
  /** Host API 1.11: a Settings page, by id. */
  settings?: string
  /** A live answer: the option id of the pending prompt (the case's `pending`). */
  answer?: string
  /** The Go back option at the root (the case's `history`). */
  back?: boolean
  /** A project by name, as a place: its project leaf or any of its workspaces ("the voice chat workspace"). */
  place?: string
  /** "New chat in <project>", by the project's name. */
  newChat?: string
  /** "Go forward" (history.ts): the forward option, by a history command (steps.ts). */
  forward?: boolean
  /** With back or forward: how many places the words ask for ("twice" is 2). */
  steps?: number
  /** "start a chat in <workspace>": a new chat in that workspace, by its name (shortcut.ts). */
  newWs?: string
  /** The words name several places ("home chat" with several bots): the question, not a place. */
  choose?: boolean
  /** Test 4: a host action by the words (host-actions.ts): "collapse", "expand", "hide", "show" or "remove" and a project's name, or "theme" and light, dark or system. */
  host?: { op: 'collapse' | 'expand' | 'hide' | 'show' | 'remove'; project: string } | { op: 'theme'; value: string }
  /** Test 4: voice-nav's own panel (own-panel.ts). */
  panel?: boolean
}
/** The approval or question the agent in a chat is waiting on, for a case that has one. */
export type Pending = { orcaSessionId: string; chat: string; prompt: NavPrompt }
/** `history.pos`: where the person is in the fixture's history stack, which then offers Go back. */
export type Case = { said: string; expect: Expect; pending?: Pending; history?: { pos: number }; /** What is on screen (blocks.ts): a Settings page, a view, the sidebar. */ screen?: { view?: string; settingsPage?: string | null; leftSidebarOpen?: boolean } }

/** Every pick that counts as right: the expected id, or for a `place` the project's leaf and workspaces. */
export function acceptedIdsFor(snap: Snapshot, e: Expect, pending?: Pending): (string | null)[] {
  if (!e.place) return [expectedIdFor(snap, e, pending)]
  const p = snap.projects.find((x) => x.name === e.place)
  if (!p) throw new Error(`no project ${e.place}`)
  return [`proj:${p.id}`, ...snap.workspaces.filter((w) => w.projectId === p.id).map((w) => `ws:${w.id}`)]
}

export function expectedIdFor(snap: Snapshot, e: Expect, pending?: Pending): string | null {
  if (e.place) return acceptedIdsFor(snap, e, pending)[0]
  if (e.none || e.choose) return null
  if (e.back) return BACK_ID
  if (e.panel) return 'panel:voice-nav'
  if (e.host) {
    if (e.host.op === 'theme') return `host:theme:${e.host.value}`
    const name = e.host.project
    const p = snap.projects.find((x) => x.name === name)
    if (!p) throw new Error(`no project ${name}`)
    return `host:${e.host.op}:${p.id}`
  }
  if (e.forward) return FORWARD_ID
  if (e.newWs) {
    const w = snap.workspaces.find((x) => x.name === e.newWs)
    if (!w) throw new Error(`no workspace ${e.newWs}`)
    return `new:ws:${w.id}`
  }
  if (e.cmd) return `cmd:${e.cmd}`
  if (e.settings) return `settings:${e.settings}`
  if (e.tab) {
    const t = snap.tabs?.find((x) => x.label === e.tab)
    if (!t) throw new Error(`no tab ${e.tab}`)
    return `tab:${t.tabId}`
  }
  if (e.newChat) {
    const p = snap.projects.find((x) => x.name === e.newChat)
    if (!p) throw new Error(`no project ${e.newChat}`)
    return `new:${p.id}`
  }
  if (e.proj) {
    const p = snap.projects.find((x) => x.name === e.proj)
    if (!p) throw new Error(`no project ${e.proj}`)
    return `proj:${p.id}`
  }
  if (e.answer) {
    if (!pending) throw new Error(`answer ${e.answer} needs a pending prompt`)
    return `ans:${pending.prompt.promptId}:${e.answer}`
  }
  if (e.chat) {
    const c = snap.chats.find((x) => x.label.includes(e.chat!))
    if (!c) throw new Error(`no chat ${e.chat}`)
    // A chat in the focused workspace is its tab leaf.
    const t = snap.tabs?.find((x) => x.agentSessionId === c.sessionId)
    return t ? `tab:${t.tabId}` : `chat:${c.sessionId}`
  }
  const hits = snap.workspaces.filter((w) => (!e.ws!.project || w.project === e.ws!.project) && (!e.ws!.name || w.name === e.ws!.name))
  if (hits.length !== 1) throw new Error(`${JSON.stringify(e.ws)} matches ${hits.length} workspaces`)
  return `ws:${hits[0].id}`
}
