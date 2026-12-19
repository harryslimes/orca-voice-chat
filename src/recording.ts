// Custom recording commands (experimental, off by default). In a project that has one, "<wake word> record"
// starts a recording of the microphone and "<wake word> stop" ends it; the audio between the two phrases is
// sent as a WAV to the command's URL. Everything here is pure (no Orca, no sockets, no timers) so the rules are
// tested on their own; worker.ts feeds it frames and turns and does the I/O.
//
// How it fits voice mode: the microphone keeps streaming to the voice server while recording, so the server
// still transcribes the stop phrase. Every turn heard while recording is dropped (never sent to a chat). The
// recording itself comes from a local copy of the same frames, cut at the server's turn timestamps.

export const RECORD_MAX_SECONDS_DEFAULT = 120
// Mic audio kept before a recording starts: the start phrase's turn ends (audio_end_ms) a second or more before
// its transcript arrives, so the recording's first samples are already in the past when it starts.
export const RECORD_PREROLL_MS = 30_000
// Kept past the maximum length while recording: the stop phrase's transcript arrives after its audio.
export const RECORD_SLACK_MS = 30_000
// Shorter than this is "nothing recorded" and isn't sent.
export const RECORD_MIN_MS = 300

export type RecordCommand = {
  // As written in the setting: a project's name (compared ignoring case) or its id (exact).
  project: string
  wakeWord: string
  startPhrase: string
  stopPhrase: string
  url: string
  // How it is named aloud and in the panel: the wake word, capitalised ("Reaper").
  label: string
}

// Lowercase words, no punctuation: "Reaper, stop." → "reaper stop".
export function normalisePhrase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function capitalise(words: string): string {
  return words.replace(/(^|\s)(\p{L})/gu, (_m, sp: string, c: string) => sp + c.toUpperCase())
}

// The `recordCommands` setting, one per line:
//   <project name or id> = <wake word> | <URL> [| stop=<phrase>]
// e.g. "Game Music Studio = reaper | http://127.0.0.1:8765/upload | stop=reaper done". Blank lines and lines
// starting with # are skipped. A line that doesn't parse is reported and left out.
export function parseRecordCommands(setting: string): { commands: RecordCommand[]; errors: string[] } {
  const commands: RecordCommand[] = []
  const errors: string[] = []
  setting.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (!line || line.startsWith('#')) return
    const where = `line ${i + 1}`
    const eq = line.indexOf('=')
    if (eq <= 0) return void errors.push(`${where}: expected "<project> = <wake word> | <URL>"`)
    const project = line.slice(0, eq).trim()
    const parts = line
      .slice(eq + 1)
      .split('|')
      .map((p) => p.trim())
    const wakeWord = normalisePhrase(parts[0] ?? '')
    if (!wakeWord) return void errors.push(`${where}: no wake word`)
    let url = ''
    let stop = ''
    for (const p of parts.slice(1)) {
      const kv = /^stop\s*=\s*(.*)$/i.exec(p)
      if (kv) stop = normalisePhrase(kv[1])
      else if (p && !url) url = p
      else if (p) return void errors.push(`${where}: didn't understand "${p}"`)
    }
    if (!url) return void errors.push(`${where}: no URL`)
    try {
      const u = new URL(url)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('not http')
    } catch {
      return void errors.push(`${where}: "${url}" isn't an http(s) URL`)
    }
    const startPhrase = `${wakeWord} record`
    const stopPhrase = stop || `${wakeWord} stop`
    if (stopPhrase === startPhrase) return void errors.push(`${where}: the stop phrase can't be the start phrase`)
    commands.push({ project, wakeWord, startPhrase, stopPhrase, url, label: capitalise(wakeWord) })
  })
  return { commands, errors }
}

// What a workspace is known by, for matching a command's project: its project's name and id (workspace.list), its
// own id, and, for a workspace on a paired server that workspace.list doesn't hold, what can be read from its id
// ("<repo id>::<path>") and from that server's repo and project lists.
export type WorkspaceInfo = {
  id: string
  project?: string | null
  projectId?: string | null
  path?: string | null
  // More names and ids for it: the paired server's repo and project, when known.
  aliases?: (string | null | undefined)[]
}

// Case ignored, and "-", "_" and spaces count as the same: "Game Music Studio" = "game-music-studio".
export function matchKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim()
}

function basename(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
}

// Every key a workspace can be matched by. A paired server's workspace id may carry a "runtime:<server>|" prefix;
// a worktree's id is "<repo id>::<path>".
export function workspaceKeys(ws: WorkspaceInfo): string[] {
  const own = ws.id.replace(/^runtime:[^|]+\|/, '')
  const sep = own.indexOf('::')
  const repoId = sep > 0 ? own.slice(0, sep) : ''
  const path = ws.path || (sep > 0 ? own.slice(sep + 2) : '')
  const keys = [ws.project, ws.projectId, ws.id, own, repoId, path ? basename(path) : '', ...(ws.aliases ?? [])]
  return [...new Set(keys.filter((k): k is string => !!k && !!k.trim()).map(matchKey))]
}

// The command for a workspace: the first line whose project is one of the workspace's keys (workspaceKeys). Null when
// the workspace isn't known or no line names it.
export function commandForWorkspace(commands: readonly RecordCommand[], ws: WorkspaceInfo | null | undefined): RecordCommand | null {
  if (!ws) return null
  const keys = new Set(workspaceKeys(ws))
  return commands.find((c) => keys.has(matchKey(c.project))) ?? null
}

// The repo id in a paired server's worktree id ("<repo id>::<path>"), or null.
export function repoIdOf(workspaceId: string): string | null {
  const own = workspaceId.replace(/^runtime:[^|]+\|/, '')
  const sep = own.indexOf('::')
  return sep > 0 ? own.slice(0, sep) : null
}

// What a paired server's `orca repo list` and `orca project list` say about one repo: its name and path, and the
// project holding it (name and id).
export function remoteAliases(
  repoId: string,
  repos: readonly { id: string; displayName?: string; path?: string }[],
  projects: readonly { id: string; displayName?: string; sourceRepoIds?: string[] }[]
): string[] {
  const repo = repos.find((r) => r.id === repoId)
  const project = projects.find((p) => p.sourceRepoIds?.includes(repoId))
  return [repo?.displayName, repo?.path ? basename(repo.path) : '', project?.displayName, project?.id].filter((x): x is string => !!x)
}

// "hey", "ok" or "okay" before the phrase ("Okay reaper, record").
const GREETING = /^(?:(?:hey|ok|okay)\s+)+/

// The turn starts with the phrase: "Reaper, record." and "reaper record the next take" do; "the reaper record" doesn't.
export function startsWithPhrase(transcript: string, phrase: string): boolean {
  const text = normalisePhrase(transcript).replace(GREETING, '')
  return text === phrase || text.startsWith(`${phrase} `)
}

// Where the stop phrase is in a turn: the whole turn ("Reaper stop."), the end of a longer one (humming the
// transcriber wrote as words, then "reaper stop" with no pause), or not at the end at all.
export function stopPhraseIn(transcript: string, phrase: string): 'clean' | 'merged' | 'none' {
  const text = normalisePhrase(transcript)
  if (text === phrase) return 'clean'
  return text.endsWith(` ${phrase}`) ? 'merged' : 'none'
}

// A stretch of audio in the recorder's local sample count (see Recorder).
export type Span = { start: number; end: number }

// The speech of each turn, from the server's speech_started / speech_stopped (or, in push to talk, the key
// presses). A turn can have several spans (a pause it waited out); its span is their union. The next turn's
// speech can start before this one's transcript arrives, so an open span is left for the next turn. When the
// server names items, spans are matched by item id.
export class TurnSpans {
  private spans: { id?: string; start: number; end: number | null }[] = []

  started(at: number, id?: string): void {
    this.spans.push({ id, start: at, end: null })
    if (this.spans.length > 64) this.spans.shift()
  }

  stopped(at: number, id?: string): void {
    for (let i = this.spans.length - 1; i >= 0; i--) {
      const s = this.spans[i]
      if (s.end === null && (id === undefined || s.id === undefined || s.id === id)) {
        s.end = Math.max(at, s.start)
        return
      }
    }
  }

  // The finished turn's span, and forget it. `now` ends a span whose stop never came (only when nothing closed is
  // there to use).
  take(id: string | undefined, now: number): Span | null {
    let mine = id === undefined ? [] : this.spans.filter((s) => s.id === id)
    if (!mine.length) mine = this.spans.filter((s) => s.end !== null)
    if (!mine.length) mine = this.spans.slice(0, 1)
    if (!mine.length) return null
    this.spans = this.spans.filter((s) => !mine.includes(s))
    return { start: Math.min(...mine.map((s) => s.start)), end: Math.max(...mine.map((s) => s.end ?? Math.max(now, s.start))) }
  }

  clear(): void {
    this.spans = []
  }
}

type Frame = { local: number; epoch: number; sent: number | null; pcm: Buffer }

// A copy of the mic: every frame, with its place in a running local sample count, and (when it was sent to the
// server) its place on the server's clock. The server's audio_start_ms / audio_end_ms count the audio appended on
// this connection, so a reconnect starts a new epoch at 0. Frames not sent (the socket was down) are kept for the
// recording but have no server time. Mono PCM16.
export class Recorder {
  private frames: Frame[] = []
  private local = 0
  private epoch = 0
  private sent = 0
  private holdFrom: number | null = null

  constructor(
    readonly rate: number,
    private readonly keepMs = RECORD_PREROLL_MS,
    private maxHoldMs = RECORD_MAX_SECONDS_DEFAULT * 1000 + RECORD_SLACK_MS
  ) {}

  add(pcm: Buffer, sent: boolean): void {
    const n = pcm.length >> 1
    if (!n) return
    this.frames.push({ local: this.local, epoch: this.epoch, sent: sent ? this.sent : null, pcm })
    this.local += n
    if (sent) this.sent += n
    this.trim()
  }

  // A new connection: the server's clock starts again at 0.
  reconnected(): void {
    this.epoch++
    this.sent = 0
  }

  now(): number {
    return this.local
  }

  // The local sample at a time on the current connection's server clock. Past the newest frame sent: now.
  // Before the oldest kept: the oldest kept.
  atServerMs(ms: number): number {
    const target = Math.max(0, Math.round((ms * this.rate) / 1000))
    let oldest: number | null = null
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i]
      if (f.epoch !== this.epoch || f.sent === null) continue
      const n = f.pcm.length >> 1
      if (target >= f.sent + n) return oldest ?? f.local + n
      if (target >= f.sent) return f.local + (target - f.sent)
      oldest = f.local
    }
    return oldest ?? this.local
  }

  // Keep everything from this sample on (up to the hold limit) until release.
  hold(from: number, maxMs?: number): void {
    if (maxMs !== undefined) this.maxHoldMs = maxMs + RECORD_SLACK_MS
    this.holdFrom = from
  }

  release(): void {
    this.holdFrom = null
    this.trim()
  }

  // The audio from `from` to `to` (local samples), as much of it as is kept.
  slice(from: number, to: number): Buffer {
    const out: Buffer[] = []
    for (const f of this.frames) {
      const n = f.pcm.length >> 1
      const a = Math.max(from, f.local)
      const b = Math.min(to, f.local + n)
      if (b <= a) continue
      out.push(f.pcm.subarray((a - f.local) * 2, (b - f.local) * 2))
    }
    return Buffer.concat(out)
  }

  private trim(): void {
    const keepFrom =
      this.holdFrom !== null
        ? Math.max(this.holdFrom, this.local - (this.maxHoldMs * this.rate) / 1000)
        : this.local - (this.keepMs * this.rate) / 1000
    while (this.frames.length > 1) {
      const f = this.frames[0]
      if (f.local + (f.pcm.length >> 1) > keepFrom) break
      this.frames.shift()
    }
  }
}

// Where the stop phrase starts in a turn it shares with humming (no pause, so the server's turn starts with the
// humming). `pcm` is that turn's audio; the answer is a sample offset into it. Quiet at the end is skipped first.
// Then, in a window before the end sized to the phrase, the latest pause (`gapMs` of quiet) is the cut; with no
// pause, a fixed length per word of the phrase is cut. Errs towards cutting a little humming rather than leaving
// the phrase's first word in.
export function mergedStopCut(pcm: Buffer, rate: number, phraseWords: number, opts: { frameMs?: number; gapMs?: number; quietDb?: number } = {}): number {
  const frameMs = opts.frameMs ?? 20
  const gapMs = opts.gapMs ?? 100
  const quietDb = opts.quietDb ?? -45
  const words = Math.max(1, phraseWords)
  const frame = Math.max(1, Math.round((rate * frameMs) / 1000))
  const total = pcm.length >> 1
  const count = Math.floor(total / frame)
  if (!count) return 0
  const db: number[] = []
  for (let k = 0; k < count; k++) {
    let sum = 0
    for (let j = 0; j < frame; j++) {
      const v = pcm.readInt16LE((k * frame + j) * 2) / 32768
      sum += v * v
    }
    db.push(10 * Math.log10(sum / frame + 1e-12))
  }
  const loud = Math.max(...db)
  // Quiet relative to the turn too: a loud hum on a noisy mic never reaches -45 dBFS.
  const quiet = (d: number) => d < Math.max(quietDb, loud - 30)
  let end = count
  while (end > 0 && quiet(db[end - 1])) end--
  const toFrames = (ms: number) => Math.round(ms / frameMs)
  const fixed = Math.max(0, end - toFrames(450 * words))
  const latest = end - toFrames(300 * words)
  const earliest = Math.max(0, end - toFrames(1000 * words))
  const need = Math.max(1, toFrames(gapMs))
  let run = 0
  for (let k = latest - 1; k >= earliest; k--) {
    if (quiet(db[k])) {
      run++
      if (run >= need) {
        // k is the first frame of a pause of at least `need` frames: cut where the quiet begins.
        let start = k
        while (start > earliest && quiet(db[start - 1])) start--
        return start * frame
      }
    } else run = 0
  }
  return fixed * frame
}

export type RecordAction =
  // Not a recording turn: the normal flow (navigation, the chat) has it.
  | { kind: 'pass' }
  | { kind: 'start'; cmd: RecordCommand; from: number }
  // Heard while recording (or a stop phrase with nothing recording): dropped, never sent to a chat.
  | { kind: 'drop'; why: string }
  | { kind: 'stop'; cmd: RecordCommand; from: number; to: number; why: 'phrase' | 'max' | 'voice off'; merged: boolean }

// The recording state machine. `cut` finds the stop phrase in a turn it shares with humming (mergedStopCut over
// the recorder's audio of that span).
export class RecordGate {
  private rec: { cmd: RecordCommand; from: number } | null = null

  constructor(private readonly deps: { cut: (span: Span, cmd: RecordCommand) => number }) {}

  recording(): { cmd: RecordCommand; from: number } | null {
    return this.rec
  }

  // A finished turn. `cmd` is the command for the voice target's project now (null: none, or the feature is off);
  // `span` is the turn's speech; `now` the newest local sample, used when the turn has no span.
  onTurn(transcript: string, span: Span | null, cmd: RecordCommand | null, now: number): RecordAction {
    const rec = this.rec
    if (rec) {
      const where = stopPhraseIn(transcript, rec.cmd.stopPhrase)
      if (where === 'none') return { kind: 'drop', why: 'recording' }
      let to: number
      if (!span) to = now
      else if (where === 'clean') to = span.start
      else to = span.start + Math.max(0, this.deps.cut(span, rec.cmd))
      this.rec = null
      return { kind: 'stop', cmd: rec.cmd, from: rec.from, to: Math.max(rec.from, to), why: 'phrase', merged: where === 'merged' }
    }
    if (!cmd) return { kind: 'pass' }
    if (startsWithPhrase(transcript, cmd.startPhrase)) {
      this.rec = { cmd, from: span ? span.end : now }
      return { kind: 'start', cmd, from: this.rec.from }
    }
    if (stopPhraseIn(transcript, cmd.stopPhrase) === 'clean') return { kind: 'drop', why: 'not recording' }
    return { kind: 'pass' }
  }

  // The maximum length was reached, or voice mode is going off: stop at `to`.
  end(to: number, why: 'max' | 'voice off'): RecordAction {
    const rec = this.rec
    if (!rec) return { kind: 'pass' }
    this.rec = null
    return { kind: 'stop', cmd: rec.cmd, from: rec.from, to: Math.max(rec.from, to), why, merged: false }
  }
}

export function spokenSeconds(seconds: number): string {
  const n = Math.max(1, Math.round(seconds))
  return n === 1 ? '1 second' : `${n} seconds`
}

// A filename for the upload: "reaper-2026-12-19T01-37-39Z.wav".
export function recordingFilename(cmd: RecordCommand, at: Date): string {
  const stamp = at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-')
  return `${cmd.wakeWord.replace(/\s+/g, '-')}-${stamp}.wav`
}

export type Fetch = (url: string, init: { method: string; body: FormData; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; statusText?: string }>

// POSTs the WAV as multipart: `file` (the WAV), `project`, `wake_word`, `duration_seconds`. Resolves with what to
// say and show; never throws.
export async function uploadRecording(
  cmd: RecordCommand,
  wavBytes: Uint8Array,
  seconds: number,
  at: Date,
  fetchFn: Fetch,
  timeoutMs = 30_000
): Promise<{ ok: boolean; message: string }> {
  const form = new FormData()
  form.append('file', new Blob([new Uint8Array(wavBytes)], { type: 'audio/wav' }), recordingFilename(cmd, at))
  form.append('project', cmd.project)
  form.append('wake_word', cmd.wakeWord)
  form.append('duration_seconds', seconds.toFixed(2))
  try {
    const res = await fetchFn(cmd.url, { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { ok: false, message: `Couldn't send the recording to ${cmd.label}: it answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}.` }
    return { ok: true, message: `Sent ${spokenSeconds(seconds)} to ${cmd.label}.` }
  } catch (err) {
    const why = err instanceof Error ? (err.name === 'TimeoutError' ? 'no answer in time' : err.message) : String(err)
    return { ok: false, message: `Couldn't send the recording to ${cmd.label}: ${why}.` }
  }
}

// A short cue: two rising notes when recording starts, two falling when it stops. Mono PCM16.
export function cueTone(kind: 'start' | 'stop', rate: number): Buffer {
  const notes = kind === 'start' ? [660, 990] : [990, 660]
  const noteMs = 90
  const n = Math.round((rate * noteMs) / 1000)
  const out = Buffer.alloc(n * notes.length * 2)
  notes.forEach((hz, i) => {
    for (let j = 0; j < n; j++) {
      // A short fade at each end so the notes don't click.
      const env = Math.min(1, j / (n * 0.1), (n - j) / (n * 0.1))
      const v = Math.sin((2 * Math.PI * hz * j) / rate) * env * 0.25
      out.writeInt16LE(Math.round(v * 32767), (i * n + j) * 2)
    }
  })
  return out
}
