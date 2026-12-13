// Builds eval/fixture-1.11.json: the 35-utterance fixture's snapshot, extended with what host API 1.11
// reads (tabs of the focused workspace, Settings pages, palette commands, a paired server's workspace
// and project), plus the 35 original utterances and 15 for the new features. The pages and commands
// are a capture from the fork's dev app (eval/host-1.11-capture.json); the rest is synthetic.
//   node --experimental-strip-types eval/build-fixture-1.11.ts
import { readFileSync, writeFileSync } from 'node:fs'
import type { Case, Pending } from './cases.ts'

type Base = { snapshot: { orcaVersion: string; projects: unknown[]; workspaces: { id: string; projectId?: string; lastActivityAt?: number }[]; focused: { workspaceId: string }; chats: unknown[] }; catalog: unknown }
const base = JSON.parse(readFileSync(new URL('./fixture.json', import.meta.url), 'utf8')) as Base
const capture = JSON.parse(readFileSync(new URL('./host-1.11-capture.json', import.meta.url), 'utf8')) as { pages: unknown[]; commands: { id: string; callable: boolean; source: string }[] }
const utterances = JSON.parse(readFileSync(new URL('./utterances.json', import.meta.url), 'utf8')) as Case[]

const focused = base.snapshot.focused.workspaceId
const chatSession = '518d3be9-ada3-448d-97d3-6bedba48e973'
const tabs = [
  { tabId: 'tab-terminal-1', kind: 'terminal', label: 'Terminal 1', workspaceId: focused, active: false, agentSessionId: null },
  { tabId: 'tab-terminal-2', kind: 'terminal', label: 'Terminal 2', workspaceId: focused, active: false, agentSessionId: null },
  { tabId: 'tab-chat', kind: 'chat', label: 'Voice mode chat', workspaceId: focused, active: true, agentSessionId: chatSession },
  { tabId: 'tab-readme', kind: 'editor', label: 'README.md', workspaceId: focused, active: false, agentSessionId: null }
]
const pairedProject = { id: 'runtime:tensorfold|repo-tensorfold', name: 'tensorfold' }
const pairedWs = {
  id: 'runtime:tensorfold|ws-tensorfold-main',
  name: 'main',
  kind: 'worktree',
  project: 'tensorfold',
  projectId: pairedProject.id,
  path: '/srv/tensorfold/main',
  branch: 'main',
  lastActivityAt: Math.max(...base.snapshot.workspaces.map((w) => w.lastActivityAt ?? 0)) - 3600_000,
  server: 'paired server'
}
// The owner's voice-chat project (live test, 2026-12-13): two workspaces, one named after its branch.
const voiceChatProject = { id: 'runtime:local-server|repo-voice-chat', name: 'voice-chat' }
const voiceChatWs = [
  { id: 'runtime:local-server|repo-voice-chat::/srv/voice-chat', name: 'master', kind: 'worktree', project: 'voice-chat', projectId: voiceChatProject.id, path: '/srv/voice-chat', branch: 'master', lastActivityAt: pairedWs.lastActivityAt - 7200_000, server: 'paired server' },
  { id: 'runtime:local-server|repo-voice-chat::/srv/workspaces/voice-chat/wreckfish', name: 'Vc 1 voice chat', kind: 'worktree', project: 'voice-chat', projectId: voiceChatProject.id, path: '/srv/workspaces/voice-chat/wreckfish', branch: 'feat/VC-1', lastActivityAt: pairedWs.lastActivityAt - 1800_000, server: 'paired server' }
]
const snapshot = {
  ...base.snapshot,
  modern: true,
  projects: [...base.snapshot.projects, pairedProject, voiceChatProject],
  workspaces: [...base.snapshot.workspaces, pairedWs, ...voiceChatWs],
  chats: [...base.snapshot.chats, { workspaceId: focused, sessionId: chatSession, label: 'Voice mode chat' }],
  tabs,
  pages: capture.pages,
  // voice-nav is part of voice-chat now: its own commands are gone (they were never offered anyway).
  commands: capture.commands.filter((c) => !c.id.startsWith('plugin:local.voice-nav/'))
}

const pending: Pending = {
  orcaSessionId: chatSession,
  chat: 'Voice mode chat',
  prompt: { promptId: 'p-1', kind: 'approval', title: 'Run npm test in the workspace?', allowsText: false, options: [{ id: 'allow', label: 'Allow' }, { id: 'allow-always', label: 'Always allow' }, { id: 'deny', label: 'Deny' }] }
}
const added: Case[] = [
  { said: 'take me to the TensorFold workspace', expect: { ws: { project: 'tensorfold' } } },
  // A project with one workspace has no project leaf: its workspace is the place.
  { said: 'open the snowstorm project', expect: { ws: { project: 'snomed/snowstorm' } } },
  { said: 'go to the governor chat', expect: { chat: 'Orca governor branch' } },
  { said: 'next tab', expect: { cmd: 'tab.nextAllTypes' } },
  { said: 'open the voice settings', expect: { settings: 'voice' } },
  { said: 'close the ports panel', expect: { cmd: 'sidebar.ports.toggle' } },
  { said: 'approve that', expect: { answer: 'allow' }, pending },
  { said: 'deny that one', expect: { answer: 'deny' }, pending },
  { said: 'switch to the voice mode chat tab here', expect: { tab: 'Voice mode chat' } },
  { said: 'go to terminal two', expect: { tab: 'Terminal 2' } },
  { said: 'open the plugins settings', expect: { settings: 'plugins' } },
  { said: 'run the probe echo command', expect: { cmd: 'plugin:local.probe/probe.echo' } },
  { said: 'show me the tasks view', expect: { cmd: 'view.tasks' } },
  { said: 'open the picopedia project', expect: { proj: 'tools/picopedia' } },
  { said: 'go to the tensorfold project', expect: { ws: { project: 'tensorfold' } } },
  // The owner's live test (2026-12-13): each should go in one turn.
  { said: 'Open the voice chat workspace.', expect: { place: 'voice-chat' } },
  { said: 'Open the Voice Chat project.', expect: { proj: 'voice-chat' } },
  { said: 'Open Settings.', expect: { cmd: 'app.settings' } },
  { said: 'Open App Settings.', expect: { cmd: 'app.settings' } },
  { said: 'Open appearance.', expect: { settings: 'appearance' } }
]
const out = { name: 'fixture-1.11', snapshot, catalog: base.catalog, cases: [...utterances, ...added] }
writeFileSync(new URL('./fixture-1.11.json', import.meta.url), JSON.stringify(out, null, 1) + '\n')
console.log(`fixture-1.11.json: ${out.cases.length} cases (${utterances.length} original, ${added.length} new), ${snapshot.workspaces.length} workspaces, ${tabs.length} tabs, ${capture.pages.length} pages, ${capture.commands.length} commands`)
