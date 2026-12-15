// Which chat a voice turn goes to. Voice mode has one mic and one session, but the person moves
// between workspaces while it is on: in "follow" mode the target is the newest chat in the focused
// workspace, in "pinned" mode it stays put. Kept free of Orca and the CLI (both come in as deps)
// so the timing rules below can be tested with fakes.

export type Chat = {
  sessionId: string
  title: string
  envArgs: string[]
  agent: string
  // The workspace it's in, as Orca's sidebar names it (the chat's own title can be quite different).
  workspace?: string
  // Set on a chat that does not exist yet: the focused workspace had none, so the first turn sent
  // to it starts one there (see ChatTarget.resolve). Its sessionId is only a placeholder.
  start?: { workspaceId: string; displayName: string }
}
// The agent a started chat runs.
export const NEW_CHAT_AGENT = 'claude'

export function unstartedChat(ctx: { workspaceId: string; displayName: string }, envArgs: string[]): Chat {
  return {
    sessionId: `new:${ctx.workspaceId}`,
    title: `new chat in ${ctx.displayName}`,
    workspace: ctx.displayName,
    envArgs,
    agent: NEW_CHAT_AGENT,
    start: { workspaceId: ctx.workspaceId, displayName: ctx.displayName }
  }
}

export function startingNotice(displayName: string): string {
  return `No chat open in ${displayName} yet: speaking starts one`
}

// What `orca agent launch --json` returns, as far as it is used here.
export type LaunchResult = {
  outcome?: { kind?: string; handle?: string; sessionId?: string }
  receipt?: { detail?: string }
}
export type FocusContext = { workspaceId?: string; displayName: string } | null
export type TargetMode = 'follow' | 'pinned'
// Whether a switch is spoken. The status bar and panel update either way.
export type AnnounceSwitch = 'off' | 'voice'

export type ListedAgent = {
  orcaSessionId?: string
  kind: string
  agent: string
  state?: string
  worktreeId?: string
  title?: string
  updatedAt?: number
}
export type WorkspaceRow = { id: string; path: string; hostId: string | null }

export type LocatorDeps = {
  listWorkspaces(): Promise<WorkspaceRow[]>
  cli<T>(args: string[], timeoutMs?: number): Promise<T>
  log(message: string): void
  // The chat tab in front in a workspace, when known: it wins over the most recently active chat.
  activeChat?(workspaceId: string): string | null
}

type HostEntry = { envArgs: string[]; path?: string }

// The id a paired Orca server gives its own workspace. The desktop's workspace.list names it
// "runtime:<server>|<id>"; the server's CLI (agent list, agent launch) knows only "<id>". A folder
// workspace's id ("folder:<uuid>") has no path in it, so only this form finds its chats.
export function serverWorkspaceId(workspaceId: string): string {
  return workspaceId.replace(/^runtime:[^|]+\|/, '')
}

// Finds the most recently active chat of a workspace, on whichever Orca host it lives.
export class ChatLocator {
  constructor(
    private readonly deps: LocatorDeps,
    // Shared across voice sessions: finding a paired server's workspace means asking every paired
    // server (up to 8 s), which would make each switch back to it feel broken.
    private readonly hosts: Map<string, HostEntry> = new Map()
  ) {}

  // A chat to target in a workspace that has none yet: nothing is started until a turn is sent to
  // it (an idle chat with no client is evicted by the server after a few minutes). Null when the
  // workspace can't be found on this machine or any paired server.
  async unstarted(ctx: { workspaceId: string; displayName: string }): Promise<Chat | null> {
    const host = await this.hostOf(ctx)
    return host ? unstartedChat(ctx, host.envArgs) : null
  }

  // Starts the chat an unstarted one stands for, in its workspace, and shows it in the app. A chat
  // that turned up there meanwhile (the person typed into the empty tab they had open) is used
  // instead of starting a second.
  async start(chat: Chat): Promise<Chat> {
    const ctx = chat.start
    if (!ctx) return chat
    const existing = await this.find(ctx)
    if (existing) return existing
    const r = await this.deps.cli<LaunchResult>(
      ['agent', 'launch', '--agent', chat.agent, '--surface', 'chat', '--worktree', `id:${serverWorkspaceId(ctx.workspaceId)}`, '--focus', ...chat.envArgs],
      60000
    )
    const out = r.outcome
    const sessionId = out?.sessionId || out?.handle?.replace(/^orca_session_id:/, '')
    if (out?.kind !== 'structured' || !sessionId)
      throw new Error(`Orca didn't start a chat in ${ctx.displayName}${r.receipt?.detail ? `: ${r.receipt.detail}` : ''}`)
    this.deps.log(`started chat ${sessionId} in ${ctx.displayName}`)
    return { sessionId, title: ctx.displayName, envArgs: chat.envArgs, agent: chat.agent, workspace: ctx.displayName }
  }

  // Which host a workspace lives on, whether or not it has a chat.
  private async hostOf(ctx: { workspaceId: string; displayName: string }): Promise<HostEntry | null> {
    const cached = this.hosts.get(ctx.workspaceId)
    if (cached) return cached
    const ws = (await this.deps.listWorkspaces()).find((w) => w.id === ctx.workspaceId)
    if (ws) {
      const hostId = ws.hostId ?? 'local'
      const entry: HostEntry = {
        envArgs: hostId.startsWith('runtime:') ? ['--environment', hostId.slice('runtime:'.length)] : [],
        path: ws.path
      }
      this.hosts.set(ctx.workspaceId, entry)
      return entry
    }
    // A paired server's workspace: ask each server whether it has it.
    const { environments } = await this.deps.cli<{ environments: { id: string; name: string }[] }>(['environment', 'list'])
    const found = await Promise.allSettled(
      environments.map(async (e) => {
        const entry: HostEntry = { envArgs: ['--environment', e.id] }
        const r = await this.deps.cli<{ worktree?: { id?: string; path?: string } }>(
          ['worktree', 'show', '--worktree', `id:${ctx.workspaceId}`, ...entry.envArgs],
          8000
        )
        return r.worktree?.id === ctx.workspaceId ? { ...entry, path: r.worktree.path } : null
      })
    )
    for (const f of found)
      if (f.status === 'fulfilled' && f.value) {
        this.hosts.set(ctx.workspaceId, f.value)
        return f.value
      }
    this.deps.log(`hostOf: ${ctx.workspaceId} not found locally or on ${environments.map((e) => e.name).join(', ')}`)
    return null
  }

  async find(ctx: { workspaceId: string; displayName: string }): Promise<Chat | null> {
    const cached = this.hosts.get(ctx.workspaceId)
    if (cached) return this.pickOn(ctx, cached)
    const workspaces = await this.deps.listWorkspaces()
    const ws = workspaces.find((w) => w.id === ctx.workspaceId)
    // workspace.list only knows this machine's workspaces: one open from a paired server is
    // missing from it, so its host is unknown here. Ask the known host first, then every paired
    // server; worktree ids carry the repo's UUID, so a match on another host is the one.
    const hostId = ws?.hostId ?? 'local'
    const first: HostEntry = {
      envArgs: hostId.startsWith('runtime:') ? ['--environment', hostId.slice('runtime:'.length)] : [],
      path: ws?.path
    }
    const here = await this.pickOn(ctx, first)
    if (ws) {
      // The host is known even when the workspace has no chat yet; remember it either way.
      this.hosts.set(ctx.workspaceId, first)
      return here
    }
    if (here) {
      this.hosts.set(ctx.workspaceId, first)
      return here
    }
    const { environments } = await this.deps.cli<{ environments: { id: string; name: string }[] }>(['environment', 'list'])
    const found = await Promise.allSettled(
      environments.map(async (e) => {
        const entry: HostEntry = { envArgs: ['--environment', e.id] }
        const chat = await this.pickOn(ctx, entry, 8000)
        return chat ? { chat, entry } : null
      })
    )
    for (const f of found)
      if (f.status === 'fulfilled' && f.value) {
        this.hosts.set(ctx.workspaceId, f.value.entry)
        return f.value.chat
      }
    this.deps.log(`findChat: ${ctx.workspaceId} not found locally or on ${environments.map((e) => e.name).join(', ')}`)
    return null
  }

  private async pickOn(ctx: { workspaceId: string; displayName: string }, host: HostEntry, timeoutMs?: number): Promise<Chat | null> {
    const r = await this.deps.cli<{ agents: ListedAgent[] }>(['agent', 'list', ...host.envArgs], timeoutMs)
    const path = host.path
    const own = serverWorkspaceId(ctx.workspaceId)
    const all = (r.agents ?? []).filter((a) => a.kind === 'chat' && !!a.orcaSessionId)
    const exact = all.filter((a) => a.worktreeId === ctx.workspaceId || a.worktreeId === own)
    // A folder can hold several workspaces ("repo::/p" and "repo::/p::workspace:<id>"); a chat in
    // one is not in the others. Matching by folder is only a fallback for the folder's own
    // workspace, whose id another host may spell differently; an extra workspace matches exactly.
    const extra = /::workspace:[^:]+$/.test(ctx.workspaceId)
    const byPath =
      exact.length || extra || path === undefined ? [] : all.filter((a) => !!a.worktreeId?.endsWith(`::${path}`))
    const chats = (exact.length ? exact : byPath).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    const shown = this.deps.activeChat?.(ctx.workspaceId)
    const c = chats.find((a) => a.orcaSessionId === shown) ?? chats[0]
    return c
      ? { sessionId: c.orcaSessionId as string, title: c.title || ctx.displayName, envArgs: host.envArgs, agent: c.agent, workspace: ctx.displayName }
      : null
  }
}

export const FOCUS_DEBOUNCE_MS = 400
// How often a waiting "Now talking to …" checks whether the line has gone quiet.
export const ANNOUNCE_RETRY_MS = 500

export type TargetDeps = {
  // The newest chat in a workspace, or an unstarted one (Chat.start) when it has none.
  locate(ctx: { workspaceId: string; displayName: string }): Promise<Chat | null>
  // Starts an unstarted chat; see ChatLocator.start.
  start(chat: Chat): Promise<Chat>
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  // Nothing playing, no reply in flight, the user not speaking.
  idle(): boolean
  // The target, mode or notice changed: redraw the status bar and panel.
  changed(): void
  announce(chat: Chat): void
  // Focus took the target to another chat. A reply still coming from the one left is no longer
  // wanted: the person has moved on and hasn't spoken here.
  moved(from: Chat, to: Chat): void
  log(message: string): void
}

export class ChatTarget {
  chat: Chat
  mode: TargetMode
  // Shown, never spoken: why the target didn't follow focus.
  notice = ''
  private workspaceId: string
  private focused: { workspaceId: string; displayName: string } | null = null
  private timer: unknown = null
  private announceTimer: unknown = null
  private pendingAnnounce = false
  private seq = 0
  private disposed = false
  private latched: Chat | null = null
  // A turn began while focus was unsettled: it has no chat yet and takes the settled one.
  private deferred = false
  // Lookups running for a focus change; the target is not known until they finish.
  private lookups = 0
  private waiters: (() => void)[] = []
  // The chat the person last knew they were talking to: a turn's, or the last announcement's.
  // Switching back to it needs no announcement.
  private lastKnown: string
  private sentTo = new Map<string, Chat>()
  private lastTab: string | null = null
  // Unstarted chats by placeholder id: being started, then the chat that was started.
  private starting = new Map<string, Promise<Chat>>()
  private started = new Map<string, Chat>()

  constructor(
    private readonly deps: TargetDeps,
    start: Chat,
    workspaceId: string,
    mode: TargetMode = 'follow',
    public announceSwitch: AnnounceSwitch = 'off'
  ) {
    this.chat = start
    this.workspaceId = workspaceId
    this.lastKnown = start.sessionId
    this.mode = mode
    this.notice = this.ownNotice()
  }

  // The notice the target needs whatever focus does: one that doesn't exist yet says so.
  private ownNotice(): string {
    return this.chat.start ? startingNotice(this.chat.start.displayName) : ''
  }

  dispose(): void {
    this.disposed = true
    this.seq++
    if (this.timer) this.deps.clearTimer(this.timer)
    if (this.announceTimer) this.deps.clearTimer(this.announceTimer)
    this.timer = this.announceTimer = null
    this.releaseWaiters()
  }

  focusedWorkspace(): string | null {
    return this.focused?.workspaceId ?? null
  }

  // The workspace the target chat is in.
  targetWorkspace(): string {
    return this.workspaceId
  }

  // Voice moves to a chat the person asked for (a spoken "new chat"), in the target's workspace,
  // pinned or not: they know where they are, so nothing is announced.
  adopt(chat: Chat): void {
    if (this.disposed) return
    this.seq++ // a lookup still running must not move it back
    this.chat = chat
    this.lastKnown = chat.sessionId
    this.lastTab = chat.sessionId
    this.pendingAnnounce = false
    this.notice = ''
    this.deps.changed()
  }

  // Focus moved (or its terminals changed). Debounced: flicking through workspaces on the way to
  // one must not retarget, look up or speak for each one passed.
  focusChanged(ctx: FocusContext): void {
    if (this.disposed || !ctx?.workspaceId) return
    const next = { workspaceId: ctx.workspaceId, displayName: ctx.displayName }
    if (this.focused?.workspaceId === next.workspaceId && !this.timer) {
      this.focused = next
      return
    }
    this.focused = next
    if (this.mode === 'pinned') return
    if (this.timer) this.deps.clearTimer(this.timer)
    this.timer = this.deps.setTimer(() => {
      this.timer = null
      void this.settle(next)
    }, FOCUS_DEBOUNCE_MS)
  }

  // In follow mode the old chat stops being the target the moment focus leaves its workspace, but
  // the new one is only known once the person stops flicking and the lookup returns. Between the
  // two a new turn has no destination, so it waits (about FOCUS_DEBOUNCE_MS) instead of landing
  // in a chat the person has already left.
  private unsettled(): boolean {
    if (this.disposed || this.mode === 'pinned') return false
    if (this.lookups > 0) return true
    return this.timer !== null && this.focused !== null && this.focused.workspaceId !== this.workspaceId
  }

  private releaseWaiters(): void {
    if (this.unsettled()) return
    const waiting = this.waiters
    this.waiters = []
    for (const w of waiting) w()
  }

  private settled(): Promise<void> {
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  // The chat tab in front in the focused workspace (polled; Orca sends no event for it). Another
  // chat's tab coming to the front retargets like a focus change. A tab already looked up isn't
  // looked up again each poll, even when it led nowhere (a chat the CLI doesn't list).
  tabShown(sessionId: string | null): void {
    if (!sessionId || this.disposed || this.mode === 'pinned' || !this.focused || this.unsettled()) return
    if (this.focused.workspaceId !== this.workspaceId) return // a workspace switch is under way
    if (sessionId === this.chat.sessionId || sessionId === this.lastTab) return
    this.lastTab = sessionId
    void this.settle(this.focused, true)
  }

  private async settle(ctx: { workspaceId: string; displayName: string }, sameWorkspace = false): Promise<void> {
    this.lookups++
    try {
      await this.settleInner(ctx, sameWorkspace)
    } finally {
      this.lookups--
      this.releaseWaiters()
    }
  }

  private async settleInner(ctx: { workspaceId: string; displayName: string }, sameWorkspace = false): Promise<void> {
    const seq = ++this.seq
    if (ctx.workspaceId === this.workspaceId && !sameWorkspace) {
      // Back where the target already is: a re-lookup could hop to a sibling chat that merely
      // updated more recently, which is not a focus change.
      if (this.notice !== this.ownNotice()) {
        this.notice = this.ownNotice()
        this.deps.changed()
      }
      return
    }
    let found: Chat | null = null
    try {
      found = await this.deps.locate(ctx)
    } catch (err) {
      this.deps.log(`focus lookup failed for ${ctx.displayName}: ${err instanceof Error ? err.message : String(err)}`)
    }
    if (seq !== this.seq || this.disposed || this.mode === 'pinned') return
    if (!found) {
      this.notice = `Couldn't find ${ctx.displayName}, still on ${this.chat.title}`
      this.deps.changed()
      return
    }
    if (found.start) found = this.started.get(found.sessionId) ?? found
    this.notice = found.start ? startingNotice(ctx.displayName) : ''
    const from = this.chat
    this.chat = found
    this.workspaceId = ctx.workspaceId
    this.deps.changed()
    if (from.sessionId !== found.sessionId) this.deps.moved(from, found)
    this.pendingAnnounce = true
    this.maybeAnnounce()
  }

  // Spoken only into silence: never over a reply or the person, and not at all when the target is
  // where they already think it is.
  private maybeAnnounce(): void {
    if (this.announceTimer) this.deps.clearTimer(this.announceTimer)
    this.announceTimer = null
    if (!this.pendingAnnounce || this.disposed) return
    if (this.announceSwitch === 'off') {
      this.pendingAnnounce = false
      return
    }
    if (this.chat.sessionId === this.lastKnown) {
      this.pendingAnnounce = false
      return
    }
    if (this.latched || this.deferred || !this.deps.idle()) {
      this.announceTimer = this.deps.setTimer(() => this.maybeAnnounce(), ANNOUNCE_RETRY_MS)
      return
    }
    this.pendingAnnounce = false
    this.lastKnown = this.chat.sessionId
    this.deps.announce(this.chat)
  }

  setMode(mode: TargetMode): void {
    if (mode === this.mode) return
    this.mode = mode
    this.notice = this.ownNotice()
    if (mode === 'pinned') {
      this.seq++ // a lookup still running for the old focus must not move a fresh pin
      if (this.timer) this.deps.clearTimer(this.timer)
      this.timer = null
      this.deps.changed()
      this.releaseWaiters()
      return
    }
    this.deps.changed()
    // Unpinning means "go where I am now", without waiting out the debounce.
    if (this.focused) void this.settle(this.focused)
  }

  // The chat a turn really goes to: an unstarted one is started now, at the first turn sent to it,
  // and only once however many turns arrive while it starts. Throws when it can't be started; the
  // next turn tries again.
  async resolve(chat: Chat): Promise<Chat> {
    if (!chat.start) return chat
    const done = this.started.get(chat.sessionId)
    if (done) return done
    let pending = this.starting.get(chat.sessionId)
    if (!pending) {
      pending = this.deps.start(chat)
      this.starting.set(chat.sessionId, pending)
    }
    let real: Chat
    try {
      real = await pending
    } finally {
      this.starting.delete(chat.sessionId)
    }
    this.started.set(chat.sessionId, real)
    for (const [item, c] of this.sentTo) if (c.sessionId === chat.sessionId) this.sentTo.set(item, real)
    if (this.lastKnown === chat.sessionId) this.lastKnown = real.sessionId
    if (this.latched?.sessionId === chat.sessionId) this.latched = real
    if (this.chat.sessionId === chat.sessionId && !this.disposed) {
      this.chat = real
      this.notice = ''
      this.deps.changed()
    }
    return real
  }

  // The user started speaking (or pressed talk): this turn goes to the chat targeted now, even if
  // focus moves before they finish the sentence.
  latch(): void {
    if (this.latched || this.deferred) return
    if (this.unsettled()) this.deferred = true
    else this.latched = this.chat
  }

  // The turn was thrown away (echo, noise): the next one latches afresh.
  unlatch(): void {
    this.latched = null
    this.deferred = false
  }

  // Where a finished turn goes. `continues` is the turn the server cancelled because the user
  // kept talking: its rest belongs in the same chat as its start, wherever focus is now.
  // A turn that began (or finished) while focus is unsettled waits for it.
  async forTurn(itemId: string, continues: string | null = null): Promise<Chat> {
    const prior = continues !== null ? this.sentTo.get(continues) : undefined
    const latched = this.latched
    // Wait only while focus is still unsettled. `deferred` alone is not a reason to wait: focus
    // usually settles while the person is still talking, and a waiter registered after that has
    // nothing left to release it (the turn hung until the next focus change).
    if (!prior && !latched && this.unsettled()) await this.settled()
    const chat = prior ?? latched ?? this.chat
    this.latched = null
    this.deferred = false
    this.sentTo.set(itemId, chat)
    if (this.sentTo.size > 50) this.sentTo.delete(this.sentTo.keys().next().value as string)
    this.lastKnown = chat.sessionId
    return chat
  }
}

// The voice note goes with the first thing said to each chat: a chat switched to mid-session has
// never seen it, and its agent would answer in screenfuls. After the words, so a new chat is named
// from what was said, not from the note.
export function withVoiceNote(text: string, sessionId: string, noted: Set<string>, note: string): string {
  if (noted.has(sessionId)) return text
  noted.add(sessionId)
  return `${text}\n\n${note}`
}
