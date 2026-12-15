import { assert, test } from 'orca/testing'
import { parseCommand, type CatalogModel } from './commands'
import { runCommand, type CommandDeps } from './runcommand'
import type { Chat } from './target'

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value }))
const PI_LEVELS = ['off', 'low', 'high', 'xhigh'].map((value) => ({ value }))
const CATALOG: Record<string, CatalogModel[]> = {
  claude: [
    { id: 'claude-opus-5-5', label: 'Opus 5.5', isDefault: true, efforts: LEVELS },
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: LEVELS },
    { id: 'sonnet', label: 'Sonnet', efforts: LEVELS },
    { id: 'haiku', resolvedModel: 'claude-haiku-5-5', label: 'Haiku', efforts: LEVELS }
  ],
  pi: [
    { id: 'omlx/Qwen4-35B-A3B-oQ8e-mtp', label: 'oMLX · Qwen4 35B-A3B oQ8e (8-bit)', efforts: PI_LEVELS },
    { id: 'splash-oq8e/local/qwen4-35b-a3b-oq8e', label: 'Splash · Qwen4 35B-A3B oQ8e', isDefault: true, efforts: PI_LEVELS },
    { id: 'ijah/Qwen3.8-Flash-Next-native', label: 'Ijah · Qwen3.8 Flash-Next', efforts: PI_LEVELS }
  ],
  codex: []
}

function fake(up: Record<string, boolean> = {}) {
  const calls: string[] = []
  let n = 0
  const deps: CommandDeps = {
    cli: async <T,>(args: string[]) => {
      calls.push(args.join(' '))
      if (args[1] === 'launch') return { outcome: { kind: 'structured', sessionId: `new-${++n}` } } as T
      return {} as T
    },
    models: async (agent) => CATALOG[agent] ?? [],
    serverUp: async (agent, id) => (agent === 'pi' ? (up[id.split('/')[0]] ?? false) : null),
    log: () => undefined
  }
  return { deps, calls }
}
const claudeChat: Chat = { sessionId: 'c1', title: 'Chat', envArgs: [], agent: 'claude', workspace: 'seabass' }
const piChat: Chat = { sessionId: 'p1', title: 'Pi Chat', envArgs: [], agent: 'pi', workspace: 'seabass' }
const ctx = (chat: Chat, launched = new Map<string, string>()) => ({ chat, workspaceId: 'repo::/p::workspace:1', launched })
const say = (text: string) => parseCommand(text, 'Orca')!

test('a Claude chat switches model and effort in place, each as its own message', async () => {
  const { deps, calls } = fake()
  const out = await runCommand(say('Orca, switch to Sonnet on high'), ctx(claudeChat), deps)
  assert.deepEqual(calls, ['agent send --id c1 --text /model sonnet', 'agent send --id c1 --text /effort high'])
  assert.equal(out.say, 'Switched to Sonnet, high effort.')
  assert.equal(out.adopt, undefined)
})

test('effort alone in a Claude chat is checked against its levels and set in place', async () => {
  const { deps, calls } = fake()
  assert.equal((await runCommand(say('Orca, effort extra high'), ctx(claudeChat), deps)).say, 'Effort set to extra high.')
  assert.deepEqual(calls, ['agent send --id c1 --text /effort xhigh'])
})

test('chat commands go to Claude chats without "slash"; clear waits for a yes', async () => {
  const { deps, calls } = fake()
  assert.equal((await runCommand(say('Orca, compact'), ctx(claudeChat), deps)).say, 'Compacting the chat.')
  const ask = await runCommand(say('Orca, clear'), ctx(claudeChat), deps)
  assert.equal(ask.say, "Clear this chat's history? Say yes or no.")
  assert.deepEqual(ask.confirm, { kind: 'slash', name: 'clear', args: '' })
  assert.deepEqual(calls, ['agent send --id c1 --text /compact'], 'nothing cleared before the yes')
  await runCommand(ask.confirm!, ctx(claudeChat), deps, true)
  assert.deepEqual(calls.at(-1), 'agent send --id c1 --text /clear')
})

test('a Pi chat never gets chat commands: they would reach the model as text', async () => {
  const { deps, calls } = fake()
  assert.equal((await runCommand(say('Orca, compact'), ctx(piChat), deps)).say, "Pi chats don't take commands like compact.")
  assert.deepEqual(calls, [])
})

test('switching model in a Pi chat starts a new Pi chat on it, focused, and voice moves there', async () => {
  const { deps, calls } = fake({ ijah: true })
  const launched = new Map<string, string>()
  const out = await runCommand(say('Orca, switch to Ijah Qwen on high'), ctx(piChat, launched), deps)
  assert.deepEqual(calls, [
    'agent launch --agent pi --surface chat --worktree id:repo::/p::workspace:1 --focus --model ijah/Qwen3.8-Flash-Next-native --effort high'
  ])
  assert.equal(out.say, "New Qwen3.8 Flash-Next chat, high effort. Pi chats can't switch in place.")
  assert.equal(out.adopt?.sessionId, 'new-1')
  assert.equal(out.adopt?.agent, 'pi')
  assert.equal(launched.get('new-1'), 'ijah/Qwen3.8-Flash-Next-native')
})

test("a local model whose server is down isn't launched", async () => {
  const { deps, calls } = fake({ ijah: false })
  const out = await runCommand(say('Orca, new chat with Ijah Qwen'), ctx(piChat), deps)
  assert.equal(out.say, "Qwen3.8 Flash-Next isn't running. Start its server first.")
  assert.deepEqual(calls, [])
})

test('the same model on two runners: the one that is up, else ask which', async () => {
  const one = fake({ 'splash-oq8e': true, omlx: false })
  await runCommand(say('Orca, new chat with Qwen four eight bit'), ctx(piChat), one.deps)
  assert.match(one.calls[0], /--model splash-oq8e\/local\/qwen4-35b-a3b-oq8e$/)
  const neither = fake({})
  const out = await runCommand(say('Orca, new chat with Qwen four eight bit'), ctx(piChat), neither.deps)
  assert.equal(out.say, 'Which one: oMLX Qwen4 35B-A3B oQ8e (8-bit) or Splash Qwen4 35B-A3B oQ8e?')
  assert.deepEqual(neither.calls, [])
})

test("a model from another agent starts that agent's chat", async () => {
  const { deps, calls } = fake()
  const out = await runCommand(say('Orca, switch to Haiku'), ctx(piChat), deps)
  assert.deepEqual(calls, ['agent launch --agent claude --surface chat --worktree id:repo::/p::workspace:1 --focus --model claude-haiku-5-5'])
  assert.equal(out.say, "New Haiku chat. That's a Claude model, so it's a new chat.")
})

test('effort alone in a Pi chat uses the model it was started on, and refuses a level it lacks', async () => {
  const { deps, calls } = fake({ 'splash-oq8e': true })
  const launched = new Map([['p1', 'splash-oq8e/local/qwen4-35b-a3b-oq8e']])
  const out = await runCommand(say('Orca, effort high'), ctx(piChat, launched), deps)
  assert.match(calls[0], /--model splash-oq8e\/local\/qwen4-35b-a3b-oq8e --effort high$/)
  assert.equal(out.say, "New Qwen4 35B-A3B oQ8e chat, high effort. Pi chats can't switch in place.")
  const medium = await runCommand(say('Orca, effort medium'), ctx(piChat, launched), fake().deps)
  assert.equal(medium.say, 'Splash Qwen4 35B-A3B oQ8e takes thinking off, low, high or extra high.')
  const unknown = await runCommand(say('Orca, effort high'), ctx(piChat), fake().deps)
  assert.match(unknown.say, /I don't know which model this Pi chat is on/)
})

test('with the voice-switch extension a Pi chat switches in place, in one message', async () => {
  const withSwitch = (up: Record<string, boolean>) => {
    const f = fake(up)
    f.deps.switchesInPlace = (agent) => agent === 'claude' || agent === 'pi'
    return f
  }
  const launched = new Map<string, string>()
  const a = withSwitch({ ijah: true })
  const out = await runCommand(say('Orca, switch to Ijah Qwen on high'), ctx(piChat, launched), a.deps)
  assert.deepEqual(a.calls, ['agent send --id p1 --text /voice-model ijah/Qwen3.8-Flash-Next-native high'])
  assert.equal(out.say, 'Switched to Qwen3.8 Flash-Next, high effort.')
  assert.equal(out.adopt, undefined)
  assert.equal(launched.get('p1'), 'ijah/Qwen3.8-Flash-Next-native', 'the chat now runs it, for a later effort')

  // Effort alone: checked against the model it now runs; on an unknown model Pi picks the nearest level.
  const b = withSwitch({})
  assert.equal((await runCommand(say('Orca, effort medium'), ctx(piChat, launched), b.deps)).say, 'Ijah Qwen3.8 Flash-Next takes thinking off, low, high or extra high.')
  assert.equal((await runCommand(say('Orca, thinking off'), ctx(piChat), b.deps)).say, 'Effort set to thinking off.')
  assert.deepEqual(b.calls, ['agent send --id p1 --text /voice-thinking off'])

  // A local server that is down: nothing sent. A new chat is still a new chat.
  const c = withSwitch({ ijah: false, 'splash-oq8e': true })
  assert.equal((await runCommand(say('Orca, switch to Ijah Qwen'), ctx(piChat), c.deps)).say, "Qwen3.8 Flash-Next isn't running. Start its server first.")
  await runCommand(say('Orca, new chat with Splash Qwen'), ctx(piChat), c.deps)
  assert.match(c.calls[0], /^agent launch --agent pi .* --model splash-oq8e\/local\/qwen4-35b-a3b-oq8e$/)
})

test('a plain new chat uses the agent default; with an effort it names the default model', async () => {
  const { deps, calls } = fake()
  assert.equal((await runCommand(say('Orca, new chat'), ctx(claudeChat), deps)).say, 'New chat.')
  await runCommand(say('Orca, new chat on max'), ctx(claudeChat), deps)
  assert.deepEqual(calls, [
    'agent launch --agent claude --surface chat --worktree id:repo::/p::workspace:1 --focus',
    'agent launch --agent claude --surface chat --worktree id:repo::/p::workspace:1 --focus --model claude-opus-5-5 --effort max'
  ])
})

test('unknown models and commands are said back, and nothing runs', async () => {
  const { deps, calls } = fake()
  assert.equal((await runCommand(say('Orca, switch to Gemini'), ctx(claudeChat), deps)).say, "I couldn't find a model called gemini.")
  assert.match((await runCommand(say('Orca, make me a sandwich'), ctx(claudeChat), deps)).say, /I don't know "make me a sandwich"/)
  assert.deepEqual(calls, [])
})
