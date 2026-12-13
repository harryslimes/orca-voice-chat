// Speech for what a chat says on its own: a new assistant message that arrives while voice is on
// and no voice turn asked for it (a worker reporting back, a reply to something typed). The chat
// is read through the same window a voice reply reads (`orca agent read`), and each message is
// remembered with how much of it has been read aloud, so nothing is read twice. What was in the
// window before the reader started listening is history, and is never read.
//
// Entries carry no ids, so messages are matched across reads by content: the new window is lined up
// against the last one (the longest run where the old window's end is the new one's start). A
// streaming message only grows, so its text may be a longer version of what was held.
import { settledLength, type ReadEntry } from './reply'
import { shapeForSpeech, spokenPart } from './speech'

// A message whose text has not changed for this long counts as finished, when the agent's state
// is not known (Orca reports no state for some chats).
export const SETTLE_MS = 3000

// Something to say: `text` (may be empty, for closing a message that was already started) and
// whether it is the message's last piece.
export type Speech = { id: string; text: string; final: boolean }

type Held = {
  kind: string
  role: string | null
  text: string
  id: string
  // Characters of the spoken part already read. Infinity: nothing more to read (history, or cut off).
  spoken: number
  started: boolean
  changedAt: number
}

const CLOSED = Number.POSITIVE_INFINITY

export class UnpromptedReader {
  private held: Held[] = []
  private seq = 0

  // Takes in the chat's window as it is now. Messages that were not in the previous window and
  // cannot be placed against it (the window jumped) are history. `after`: every assistant message
  // after this index is closed, because a voice reply has read it (or was cut off) already.
  observe(entries: ReadEntry[], now: number, after?: number): void {
    const k = overlap(this.held, entries)
    const kept = this.held.slice(this.held.length - k)
    this.held = entries.map((e, i) => {
      const text = e.text ?? ''
      if (i < k) {
        const prev = kept[i]
        return { ...prev, text, changedAt: text === prev.text ? prev.changedAt : now }
      }
      return {
        kind: e.kind,
        role: e.role ?? null,
        text,
        id: `chat-${++this.seq}`,
        spoken: k === 0 ? CLOSED : 0,
        started: false,
        changedAt: now
      }
    })
    if (after !== undefined) {
      this.held.forEach((h, i) => {
        if (i > after && isAssistant(h)) h.spoken = CLOSED
      })
    }
  }

  // What to read aloud now. `finished`: the agent is known to have stopped (its state is not
  // "working"). A message is complete once something follows it, once the agent has finished, or
  // once its text has stopped changing; until then only its finished sentences are read.
  speak(finished: boolean, now: number): Speech[] {
    const out: Speech[] = []
    const last = this.held.length - 1
    this.held.forEach((h, i) => {
      if (!isAssistant(h) || h.spoken === CLOSED) return
      const done = i < last || finished || now - h.changedAt >= SETTLE_MS
      const full = spokenPart(h.text)
      const say = done ? full : full.slice(0, settledLength(full))
      const piece = say.length > h.spoken ? shapeForSpeech(say.slice(h.spoken)) : ''
      h.spoken = Math.max(h.spoken, say.length)
      if (piece) {
        out.push({ id: h.id, text: piece, final: done })
        h.started = true
      } else if (done && h.started) {
        out.push({ id: h.id, text: '', final: true })
      }
      if (done) h.spoken = CLOSED
    })
    return out
  }
}

function isAssistant(h: Held): boolean {
  return h.kind === 'message' && h.role === 'assistant'
}

// The longest k where the last k held entries are the first k of the new window.
function overlap(prev: Held[], next: ReadEntry[]): number {
  for (let k = Math.min(prev.length, next.length); k > 0; k--) {
    let same = true
    for (let i = 0; i < k && same; i++) same = sameEntry(prev[prev.length - k + i], next[i])
    if (same) return k
  }
  return 0
}

function sameEntry(p: Held, n: ReadEntry): boolean {
  if (p.kind !== n.kind) return false
  // Tool entries change state as they run; only their kind is compared.
  if (p.kind !== 'message') return true
  if (p.role !== (n.role ?? null)) return false
  const text = n.text ?? ''
  return p.role === 'assistant' ? text.startsWith(p.text) : text === p.text
}
