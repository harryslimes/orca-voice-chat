import { assert, test } from 'orca/testing'
import { ANNOUNCE_RETRY_MS, ChatLocator, ChatTarget, FOCUS_DEBOUNCE_MS, withVoiceNote, type Chat, type ListedAgent, type TargetDeps } from './target'

const chat = (id: string, title = id): Chat => ({ sessionId: id, title, envArgs: [], agent: 'claude' })
const A = chat('a', 'Chat A')
const B = chat('b', 'Chat B')
const C = chat('c', 'Chat C')

// Timers that only fire when told to, and a host lookup answered from a table.
function harness(byWorkspace: Record<string, Chat | null>, opts: { idle?: () => boolean } = {}) {
  let t = 0
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const announced: string[] = []
  const lookups: string[] = []
  let changes = 0
  const deps: TargetDeps = {
    locate: async (ctx) => {
      lookups.push(ctx.workspaceId)
      return byWorkspace[ctx.workspaceId] ?? null
    },
    setTimer: (fn, ms) => {
      const id = ++seq
      timers.set(id, { at: t + ms, fn })
      return id
    },
    clearTimer: (h) => void timers.delete(h as number),
    idle: () => (opts.idle ? opts.idle() : true),
    changed: () => void changes++,
    announce: (c) => void announced.push(c.title),
    log: () => undefined
  }
  const advance = async (ms: number) => {
    const until = t + ms
    for (;;) {
      const due = [...timers.entries()].filter(([, x]) => x.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      t = due[1].at
      due[1].fn()
      await flush()
    }
    t = until
    await flush()
  }
  return { deps, advance, announced, lookups, changes: () => changes }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}
const focus = (id: string) => ({ workspaceId: id, displayName: `ws ${id}`, branch: 'main', terminals: [] })

test('focus changes are debounced: flicking past a workspace neither retargets nor looks it up', async () => {
  const h = harness({ wsB: B, wsC: C })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS - 100)
  target.focusChanged(focus('wsC'))
  await h.advance(FOCUS_DEBOUNCE_MS - 100)
  assert.equal(target.chat.sessionId, 'a')
  assert.deepEqual(h.lookups, [])
  await h.advance(100)
  assert.equal(target.chat.sessionId, 'c')
  assert.deepEqual(h.lookups, ['wsC'])
  assert.deepEqual(h.announced, ['Chat C'])
})

test('a turn goes to the chat targeted when the user started speaking', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.latch() // speech_started
  target.focusChanged(focus('wsB')) // clicked away mid-sentence
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.chat.sessionId, 'b', 'the status follows focus at once')
  assert.equal(target.forTurn('item1').sessionId, 'a', 'but the sentence goes where it began')
  assert.equal(target.forTurn('item2').sessionId, 'b', 'the latch is for one turn only')
})

test('a dropped turn releases the latch', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.latch()
  target.unlatch() // transcription.failed
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch()
  assert.equal(target.forTurn('item1').sessionId, 'b')
})

test('a continuation goes to the same chat as the turn it continues', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.latch()
  assert.equal(target.forTurn('first').sessionId, 'a')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch() // the user kept talking; the server cancels "first" and re-sends it whole
  assert.equal(target.forTurn('rest', 'first').sessionId, 'a')
  // An unknown continued turn (evicted, or never sent) falls back to the usual rule.
  assert.equal(target.forTurn('other', 'never-seen').sessionId, 'b')
})

test('a focused workspace with no chat keeps the target and says so', async () => {
  const h = harness({ wsEmpty: null, wsA: A })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsEmpty'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.chat.sessionId, 'a')
  assert.equal(target.notice, 'No chat in ws wsEmpty, still on Chat A')
  assert.deepEqual(h.announced, [])
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.notice, '')
  assert.deepEqual(h.lookups, ['wsEmpty'], 'coming back to the target workspace needs no lookup')
})

test('pinned ignores focus; unpinning goes to the focused workspace at once', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA', 'pinned')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS * 2)
  assert.equal(target.chat.sessionId, 'a')
  assert.deepEqual(h.lookups, [])
  target.setMode('follow')
  await h.advance(0)
  assert.equal(target.chat.sessionId, 'b')
})

test('pinning during a pending lookup keeps the pinned chat', async () => {
  let release: (c: Chat) => void = () => undefined
  const h = harness({})
  h.deps.locate = () => new Promise<Chat | null>((r) => (release = r))
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.setMode('pinned')
  release(B)
  await flush()
  assert.equal(target.chat.sessionId, 'a')
})

test('the announcement waits for quiet and is dropped when back on the last chat', async () => {
  let idle = false
  const h = harness({ wsB: B, wsA: A }, { idle: () => idle })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.deepEqual(h.announced, [], 'never over a reply')
  idle = true
  await h.advance(ANNOUNCE_RETRY_MS)
  assert.deepEqual(h.announced, ['Chat B'])

  // Away and back before any quiet: nothing to say, the target is where it was.
  idle = false
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  idle = true
  await h.advance(ANNOUNCE_RETRY_MS * 2)
  assert.deepEqual(h.announced, ['Chat B'])
})

test('no announcement when the user already spoke to the new target', async () => {
  let idle = false
  const h = harness({ wsB: B }, { idle: () => idle })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch()
  target.forTurn('t1')
  idle = true
  await h.advance(ANNOUNCE_RETRY_MS * 2)
  assert.deepEqual(h.announced, [])
})

test('the voice note goes once to each chat', () => {
  const noted = new Set<string>()
  assert.equal(withVoiceNote('hi', 'a', noted, '[note]'), '[note]\n\nhi')
  assert.equal(withVoiceNote('again', 'a', noted, '[note]'), 'again')
  assert.equal(withVoiceNote('hello b', 'b', noted, '[note]'), '[note]\n\nhello b')
})

test('the locator remembers which host a workspace lives on', async () => {
  const calls: string[] = []
  const agents: Record<string, ListedAgent[]> = {
    '': [],
    'env-gx': [
      { kind: 'chat', agent: 'claude', orcaSessionId: 'old', worktreeId: 'remote-ws', title: 'Old', updatedAt: 1 },
      { kind: 'chat', agent: 'claude', orcaSessionId: 'new', worktreeId: 'remote-ws', title: 'New', updatedAt: 2 },
      { kind: 'terminal', agent: 'claude', orcaSessionId: 'term', worktreeId: 'remote-ws', updatedAt: 3 }
    ]
  }
  const loc = new ChatLocator({
    listWorkspaces: async () => (calls.push('workspace.list'), [{ id: 'local-ws', path: '/p', hostId: 'local' }]),
    cli: async <T,>(args: string[]) => {
      calls.push(args.join(' '))
      if (args[0] === 'environment') return { environments: [{ id: 'env-gx', name: 'gx' }] } as T
      return { agents: agents[args[3] ?? ''] ?? [] } as T
    },
    log: () => undefined
  })
  const first = await loc.find({ workspaceId: 'remote-ws', displayName: 'remote' })
  assert.equal(first?.sessionId, 'new')
  assert.deepEqual(first?.envArgs, ['--environment', 'env-gx'])
  calls.length = 0
  const again = await loc.find({ workspaceId: 'remote-ws', displayName: 'remote' })
  assert.equal(again?.sessionId, 'new')
  assert.deepEqual(calls, ['agent list --environment env-gx'], 'one call to the known host, no scan')
  assert.equal(await loc.find({ workspaceId: 'local-ws', displayName: 'local' }), null)
})
