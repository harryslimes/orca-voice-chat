import { assert, test } from 'orca/testing'
import {
  ANNOUNCE_RETRY_MS,
  ChatLocator,
  ChatTarget,
  FOCUS_DEBOUNCE_MS,
  startingNotice,
  unstartedChat,
  withVoiceNote,
  type Chat,
  type ListedAgent,
  type TargetDeps
} from './target'

const chat = (id: string, title = id): Chat => ({ sessionId: id, title, envArgs: [], agent: 'claude' })
const A = chat('a', 'Chat A')
const B = chat('b', 'Chat B')
const C = chat('c', 'Chat C')

// Timers that only fire when told to, and a host lookup answered from a table.
function harness(byWorkspace: Record<string, Chat | null>, opts: { idle?: () => boolean; start?: (c: Chat) => Promise<Chat> } = {}) {
  let t = 0
  let seq = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const announced: string[] = []
  const lookups: string[] = []
  const starts: string[] = []
  const moves: string[] = []
  let changes = 0
  const deps: TargetDeps = {
    locate: async (ctx) => {
      lookups.push(ctx.workspaceId)
      return byWorkspace[ctx.workspaceId] ?? null
    },
    start: async (c) => {
      starts.push(c.sessionId)
      if (opts.start) return opts.start(c)
      return chat(`real-${c.start?.workspaceId}`, `Started ${c.start?.displayName}`)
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
    moved: (from, to) => void moves.push(`${from.sessionId}>${to.sessionId}`),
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
  return { deps, advance, announced, lookups, starts, moves, changes: () => changes }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}
const focus = (id: string) => ({ workspaceId: id, displayName: `ws ${id}`, branch: 'main', terminals: [] })

test('focus changes are debounced: flicking past a workspace neither retargets nor looks it up', async () => {
  const h = harness({ wsB: B, wsC: C })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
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
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.latch() // speech_started
  target.focusChanged(focus('wsB')) // clicked away mid-sentence
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.chat.sessionId, 'b', 'the status follows focus at once')
  assert.equal((await target.forTurn('item1')).sessionId, 'a', 'but the sentence goes where it began')
  assert.equal((await target.forTurn('item2')).sessionId, 'b', 'the latch is for one turn only')
})

test('a turn started while focus is unsettled goes to the new chat, not the old one', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS / 2)
  target.latch() // speech_started, focus still settling
  let sent: Chat | null = null
  void target.forTurn('item1').then((c) => (sent = c))
  await h.advance(FOCUS_DEBOUNCE_MS / 2 - 1)
  assert.equal(sent, null, 'held until focus settles, not sent to the chat just left')
  await h.advance(1)
  assert.equal((sent as Chat | null)?.sessionId, 'b')
  assert.deepEqual(h.announced, [], 'the turn already told them where it went')
})

test('a turn started while unsettled that ends after focus settled goes out at once, to the new chat', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.focusChanged(focus('wsB'))
  target.latch() // spoke straight after clicking
  await h.advance(FOCUS_DEBOUNCE_MS) // focus settles while they are still talking
  let sent: Chat | null = null
  void target.forTurn('item1').then((c) => (sent = c))
  await flush()
  assert.equal((sent as Chat | null)?.sessionId, 'b', 'not held waiting for a settle that already happened')
})

test('a held turn in a workspace with no chat goes to the old chat with the notice shown', async () => {
  const h = harness({ wsEmpty: null })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.focusChanged(focus('wsEmpty'))
  target.latch()
  const sent = target.forTurn('item1')
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal((await sent).sessionId, 'a')
  assert.equal(target.notice, "Couldn't find ws wsEmpty, still on Chat A")
})

test('switching A to B to A inside the window changes nothing and says nothing', async () => {
  const h = harness({ wsB: B, wsA: A })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS / 4)
  target.focusChanged(focus('wsA'))
  target.latch() // back on the target: nothing to wait for
  assert.equal((await target.forTurn('item1')).sessionId, 'a')
  await h.advance(FOCUS_DEBOUNCE_MS * 2)
  assert.equal(target.chat.sessionId, 'a')
  assert.deepEqual(h.announced, [])
  assert.deepEqual(h.lookups, [])
})

test('with announceSwitch off a switch is never announced', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA')
  let changes = h.changes()
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS + ANNOUNCE_RETRY_MS * 4)
  assert.equal(target.chat.sessionId, 'b')
  assert.ok(h.changes() > changes, 'the status bar and panel still update')
  assert.deepEqual(h.announced, [])
})

test('a dropped turn releases the latch', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.latch()
  target.unlatch() // transcription.failed
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch()
  assert.equal((await target.forTurn('item1')).sessionId, 'b')
})

test('a continuation goes to the same chat as the turn it continues', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.latch()
  assert.equal((await target.forTurn('first')).sessionId, 'a')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch() // the user kept talking; the server cancels "first" and re-sends it whole
  assert.equal((await target.forTurn('rest', 'first')).sessionId, 'a')
  // An unknown continued turn (evicted, or never sent) falls back to the usual rule.
  assert.equal((await target.forTurn('other', 'never-seen')).sessionId, 'b')
})

test('a focused workspace with no chat keeps the target and says so', async () => {
  const h = harness({ wsEmpty: null, wsA: A })
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.focusChanged(focus('wsEmpty'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.chat.sessionId, 'a')
  assert.equal(target.notice, "Couldn't find ws wsEmpty, still on Chat A")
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
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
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
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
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
  const target = new ChatTarget(h.deps, A, 'wsA', 'follow', 'voice')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch()
  await target.forTurn('t1')
  idle = true
  await h.advance(ANNOUNCE_RETRY_MS * 2)
  assert.deepEqual(h.announced, [])
})

test('the voice note goes once to each chat', () => {
  const noted = new Set<string>()
  assert.equal(withVoiceNote('hi', 'a', noted, '[note]'), 'hi\n\n[note]', 'after the words, so a new chat is named from them')
  assert.equal(withVoiceNote('again', 'a', noted, '[note]'), 'again')
  assert.equal(withVoiceNote('hello b', 'b', noted, '[note]'), 'hello b\n\n[note]')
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

test("a paired server's folder workspace (a bot's Home chat) is found by the server's own id", async () => {
  // Fifth live test: pinned voice in Big Boss (~/.orca/bots/governor-desk) said "No chat in Big Boss to pin voice to".
  // The desktop lists it as runtime:<server>|folder:<uuid>; the server's CLI lists its chat under folder:<uuid>, and
  // a folder's id has no "::<path>" to match on.
  const calls: string[] = []
  const ws = 'runtime:env-bot|folder:2ea5'
  const loc = new ChatLocator({
    listWorkspaces: async () => [{ id: ws, path: '/home/me/.orca/bots/governor-desk', hostId: 'runtime:env-bot' }],
    cli: async <T,>(args: string[]) => {
      calls.push(args.join(' '))
      if (args[1] === 'launch') return { outcome: { kind: 'structured', sessionId: 's-2' } } as T
      return { agents: [{ kind: 'chat', agent: 'claude', orcaSessionId: 'home', worktreeId: 'folder:2ea5', title: 'Big Boss', updatedAt: 5 }] } as T
    },
    log: () => undefined
  })
  const found = await loc.find({ workspaceId: ws, displayName: 'Big Boss' })
  assert.equal(found?.sessionId, 'home')
  assert.deepEqual(found?.envArgs, ['--environment', 'env-bot'])
  assert.deepEqual(calls, ['agent list --environment env-bot'])
  // A chat started there names the workspace as the server knows it.
  const other = new ChatLocator({
    listWorkspaces: async () => [{ id: ws, path: '/b', hostId: 'runtime:env-bot' }],
    cli: async <T,>(args: string[]) => (calls.push(args.join(' ')), (args[1] === 'launch' ? { outcome: { kind: 'structured', sessionId: 's-2' } } : { agents: [] }) as T),
    log: () => undefined
  })
  await other.start((await other.unstarted({ workspaceId: ws, displayName: 'Big Boss' })) as Chat)
  assert.ok(calls.includes('agent launch --agent claude --surface chat --worktree id:folder:2ea5 --focus --environment env-bot'), calls.join('\n'))
})

// ------------------------------------------------ workspaces with no chat yet

const emptyWs = { workspaceId: 'wsNew', displayName: 'ws wsNew' }
const NEW = unstartedChat(emptyWs, ['--environment', 'lab'])

test('focus on a workspace with no chat targets a chat to start there, and starts nothing yet', async () => {
  const h = harness({ wsNew: NEW })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.chat.sessionId, NEW.sessionId)
  assert.equal(target.notice, startingNotice('ws wsNew'))
  assert.ok(!target.notice.startsWith('No chat in'), target.notice)
  assert.deepEqual(h.starts, [], 'an idle chat would be evicted: nothing starts until a turn is sent')
})

test('the first turn to an unstarted chat starts it once, and later turns go to the started chat', async () => {
  let release: (c: Chat) => void = () => undefined
  const h = harness({ wsNew: NEW }, { start: () => new Promise<Chat>((r) => (release = r)) })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.latch()
  const first = await target.forTurn('t1')
  assert.ok(first.start, 'the turn is told where it goes before anything starts')
  // A second turn arrives while the first is still starting the chat.
  const second = await target.forTurn('t2')
  const a = target.resolve(first)
  const b = target.resolve(second)
  await flush()
  assert.deepEqual(h.starts, [NEW.sessionId], 'one chat, however many turns arrive while it starts')
  const real = chat('real', 'docs-site')
  release(real)
  assert.equal((await a).sessionId, 'real')
  assert.equal((await b).sessionId, 'real')
  assert.equal(target.chat.sessionId, 'real', 'the target is now the started chat')
  assert.equal(target.notice, '')
  // The rest of a turn the server cancelled goes to the started chat, not a fresh placeholder.
  assert.equal((await target.forTurn('t3', 't1')).sessionId, 'real')
  assert.equal((await target.resolve(target.chat)).sessionId, 'real')
  assert.deepEqual(h.starts, [NEW.sessionId])
})

test('a chat that failed to start is tried again on the next turn', async () => {
  let fail = true
  const h = harness(
    { wsNew: NEW },
    { start: async () => (fail ? Promise.reject(new Error('host unreachable')) : chat('real', 'docs-site')) }
  )
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  const turn = await target.forTurn('t1')
  await assert.rejects(target.resolve(turn), /host unreachable/)
  assert.equal(target.chat.sessionId, NEW.sessionId)
  assert.equal(target.notice, startingNotice('ws wsNew'))
  fail = false
  assert.equal((await target.resolve(await target.forTurn('t2'))).sessionId, 'real')
  assert.equal(h.starts.length, 2)
})

test('leaving and coming back to a workspace whose chat was started keeps that chat', async () => {
  const h = harness({ wsNew: NEW, wsA: A })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  await target.resolve(await target.forTurn('t1'))
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  // agent list may not show the new chat yet: the lookup still says "unstarted".
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.chat.sessionId, 'real-wsNew')
  assert.equal(target.notice, '')
  assert.equal((await target.resolve(await target.forTurn('t2'))).sessionId, 'real-wsNew')
  assert.equal(h.starts.length, 1)
})

test('voice started in a workspace with no chat shows the notice, and keeps it when focus comes back', async () => {
  const h = harness({ wsA: A })
  const target = new ChatTarget(h.deps, NEW, 'wsNew')
  assert.equal(target.notice, startingNotice('ws wsNew'))
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS / 2)
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(target.notice, startingNotice('ws wsNew'))
})

test('pinned never follows focus into a workspace with no chat', async () => {
  const h = harness({ wsNew: NEW })
  const target = new ChatTarget(h.deps, A, 'wsA', 'pinned')
  target.focusChanged(focus('wsNew'))
  await h.advance(FOCUS_DEBOUNCE_MS * 2)
  target.latch()
  const turn = await target.forTurn('t1')
  assert.equal(turn.sessionId, 'a')
  assert.equal((await target.resolve(turn)).sessionId, 'a')
  assert.deepEqual(h.lookups, [])
  assert.deepEqual(h.starts, [])
})

function fakeCli(answers: (args: string[]) => unknown) {
  const calls: string[] = []
  const loc = new ChatLocator({
    listWorkspaces: async () => [{ id: 'local-ws', path: '/p', hostId: 'local' }],
    cli: async <T,>(args: string[]) => {
      calls.push(args.join(' '))
      return answers(args) as T
    },
    log: () => undefined
  })
  return { loc, calls }
}

test('the locator finds the host of a workspace with no chat, on a paired server too', async () => {
  const { loc, calls } = fakeCli((args) => {
    if (args[0] === 'environment') return { environments: [{ id: 'env-gx', name: 'gx' }, { id: 'env-lab', name: 'lab' }] }
    if (args[0] === 'worktree') {
      const env = args[args.indexOf('--environment') + 1]
      if (env === 'env-lab') return { worktree: { id: 'repo::/home/me/docs-site', path: '/home/me/docs-site' } }
      throw new Error('worktree not found')
    }
    return { agents: [] }
  })
  const local = await loc.unstarted({ workspaceId: 'local-ws', displayName: 'local' })
  assert.deepEqual(local?.envArgs, [])
  assert.equal(local?.start?.workspaceId, 'local-ws')
  const remote = await loc.unstarted({ workspaceId: 'repo::/home/me/docs-site', displayName: 'docs-site' })
  assert.deepEqual(remote?.envArgs, ['--environment', 'env-lab'])
  assert.equal(remote?.title, 'new chat in docs-site')
  assert.ok(calls.includes('worktree show --worktree id:repo::/home/me/docs-site --environment env-lab'), calls.join('\n'))
  calls.length = 0
  await loc.unstarted({ workspaceId: 'repo::/home/me/docs-site', displayName: 'docs-site' })
  assert.deepEqual(calls, [], 'the host is remembered')
  assert.equal(await loc.unstarted({ workspaceId: 'gone', displayName: 'gone' }), null)
})

test('starting a chat launches claude as a chat on the workspace host, in view', async () => {
  const { loc, calls } = fakeCli((args) => {
    if (args[0] === 'environment') return { environments: [{ id: 'env-lab', name: 'lab' }] }
    if (args[0] === 'worktree') return { worktree: { id: 'repo::/w', path: '/w' } }
    if (args[1] === 'launch')
      return { outcome: { kind: 'structured', handle: 'orca_session_id:s-1', sessionId: 's-1' }, receipt: { detail: 'chat' } }
    return { agents: [] }
  })
  const pending = await loc.unstarted({ workspaceId: 'repo::/w', displayName: 'w' })
  const started = await loc.start(pending as Chat)
  assert.equal(started.sessionId, 's-1')
  assert.equal(started.start, undefined)
  assert.deepEqual(started.envArgs, ['--environment', 'env-lab'])
  assert.ok(
    calls.includes('agent launch --agent claude --surface chat --worktree id:repo::/w --focus --environment env-lab'),
    calls.join('\n')
  )
})

test('starting a chat uses one that appeared meanwhile, and refuses a terminal fallback', async () => {
  let agents: ListedAgent[] = []
  const { loc, calls } = fakeCli((args) => {
    if (args[1] === 'launch') return { outcome: { kind: 'terminal', handle: 'term-1' }, receipt: { detail: 'Chat is off for claude' } }
    return { agents }
  })
  const pending = (await loc.unstarted({ workspaceId: 'local-ws', displayName: 'local' })) as Chat
  agents = [{ kind: 'chat', agent: 'claude', orcaSessionId: 'typed', worktreeId: 'local-ws', title: 'Typed', updatedAt: 1 }]
  assert.equal((await loc.start(pending)).sessionId, 'typed', 'the tab the person typed into')
  assert.ok(!calls.some((c) => c.startsWith('agent launch')))
  agents = []
  await assert.rejects(loc.start(pending), /didn't start a chat in local: Chat is off for claude/)
})

// ------------------------------------------------ replies from a chat left behind

test('moving to another chat says so, so its reply can be dropped; coming back or staying does not', async () => {
  const h = harness({ wsB: B, wsA: A, wsEmpty: null, wsNew: NEW })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsEmpty')) // nowhere to go: the target and its reply stay
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.deepEqual(h.moves, [])
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.deepEqual(h.moves, ['a>b'])
  target.focusChanged(focus('wsNew')) // a workspace with no chat yet is somewhere else too
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.deepEqual(h.moves, ['a>b', `b>${NEW.sessionId}`])
  await target.resolve(await target.forTurn('t1')) // starting that chat is not a move
  assert.deepEqual(h.moves, ['a>b', `b>${NEW.sessionId}`])
})

test('pinned: replies keep coming wherever focus goes', async () => {
  const h = harness({ wsB: B })
  const target = new ChatTarget(h.deps, A, 'wsA', 'pinned')
  target.focusChanged(focus('wsB'))
  await h.advance(FOCUS_DEBOUNCE_MS * 2)
  assert.deepEqual(h.moves, [])
})

test('a second workspace on the same folder gets its own chat, not the main workspace chat', async () => {
  const main = 'repo::/p'
  const extra = 'repo::/p::workspace:457d044b'
  const empty = 'repo::/p::workspace:401bed7d'
  const loc = new ChatLocator({
    listWorkspaces: async () => [
      { id: main, path: '/p', hostId: 'local' },
      { id: extra, path: '/p', hostId: 'local' },
      { id: empty, path: '/p', hostId: 'local' },
      { id: 'other::/p', path: '/p', hostId: 'local' }
    ],
    cli: async <T,>() =>
      ({
        agents: [
          { kind: 'chat', agent: 'claude', orcaSessionId: 'here', worktreeId: main, title: 'Main', updatedAt: 9 },
          { kind: 'chat', agent: 'pi', orcaSessionId: 'pi', worktreeId: extra, title: 'Pi Chat', updatedAt: 1 }
        ]
      }) as T,
    log: () => undefined
  })
  assert.equal((await loc.find({ workspaceId: extra, displayName: 'seabass' }))?.sessionId, 'pi')
  assert.equal(await loc.find({ workspaceId: empty, displayName: 'voice-qwen-test' }), null, 'no chat there: start one')
  assert.equal((await loc.find({ workspaceId: main, displayName: 'orca_plugins' }))?.sessionId, 'here')
  // The folder's own workspace still matches by folder when another host spells its id differently.
  assert.equal((await loc.find({ workspaceId: 'other::/p', displayName: 'p' }))?.sessionId, 'here')
})

// ------------------------------------------------ the chat tab in front

test('the locator prefers the chat tab in front over the most recently active chat', async () => {
  let shown: string | null = 'old'
  const loc = new ChatLocator({
    listWorkspaces: async () => [{ id: 'ws', path: '/p', hostId: 'local' }],
    cli: async <T,>() =>
      ({
        agents: [
          { kind: 'chat', agent: 'claude', orcaSessionId: 'old', worktreeId: 'ws', title: 'Old', updatedAt: 1 },
          { kind: 'chat', agent: 'claude', orcaSessionId: 'busy', worktreeId: 'ws', title: 'Busy worker', updatedAt: 9 }
        ]
      }) as T,
    log: () => undefined,
    activeChat: () => shown
  })
  assert.equal((await loc.find({ workspaceId: 'ws', displayName: 'ws' }))?.sessionId, 'old')
  shown = 'not-listed'
  assert.equal((await loc.find({ workspaceId: 'ws', displayName: 'ws' }))?.sessionId, 'busy', 'unknown tab: newest chat')
  shown = null
  assert.equal((await loc.find({ workspaceId: 'ws', displayName: 'ws' }))?.sessionId, 'busy')
})

test('another chat tab coming to the front retargets; the same tab again does nothing', async () => {
  const A2 = chat('a2', 'Chat A2')
  const h = harness({ wsA: A2 })
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.deepEqual(h.lookups, [], 'already there')
  target.tabShown('a') // the target's own tab
  target.tabShown(null) // a terminal
  await h.advance(0)
  assert.deepEqual(h.lookups, [])
  target.tabShown('a2')
  await h.advance(0)
  assert.equal(target.chat.sessionId, 'a2')
  assert.deepEqual(h.moves, ['a>a2'], 'a reply still coming from the other tab is dropped')
  target.tabShown('a2')
  await h.advance(0)
  assert.deepEqual(h.lookups, ['wsA'], 'looked up once')
})

test('a turn started while the tab switch is being looked up goes to the new tab', async () => {
  let release: (c: Chat) => void = () => undefined
  const h = harness({})
  h.deps.locate = () => new Promise<Chat | null>((r) => (release = r))
  const target = new ChatTarget(h.deps, A, 'wsA')
  target.focusChanged(focus('wsA'))
  await h.advance(FOCUS_DEBOUNCE_MS)
  target.tabShown('a2')
  target.latch()
  let sent: Chat | null = null
  void target.forTurn('t1').then((c) => (sent = c))
  await flush()
  assert.equal(sent, null)
  release(chat('a2'))
  await flush()
  assert.equal((sent as Chat | null)?.sessionId, 'a2')
})

test('pinned ignores the tab in front; so does a workspace switch in progress', async () => {
  const h = harness({ wsA: chat('a2'), wsB: B })
  const pinned = new ChatTarget(h.deps, A, 'wsA', 'pinned')
  pinned.focusChanged(focus('wsA'))
  pinned.tabShown('a2')
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(pinned.chat.sessionId, 'a')
  const following = new ChatTarget(h.deps, A, 'wsA')
  following.focusChanged(focus('wsB'))
  following.tabShown('b-tab')
  await h.advance(FOCUS_DEBOUNCE_MS)
  assert.equal(following.chat.sessionId, 'b')
  assert.deepEqual(h.lookups, ['wsB'])
})
