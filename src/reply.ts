// Which of a chat's assistant text is new to the listener.
//
// A reply is found by anchoring on the user message the turn sent and reading what follows it.
// When a turn is sent while the agent is still writing (a steer), Orca may not show that message
// for a while, and the anchor falls back to the newest user message: the previous turn's. Counting
// "spoken so far" per reply then restarts the previous turn's answer from its first word, read out
// as the answer to the new turn. So progress is kept per assistant message, across replies, and a
// message the listener cut off (or talked over) is closed: it is never resumed.

import { shapeForSpeech, spokenPart } from './speech'

export type ReadEntry = { kind: string; role?: string | null; text?: string }

const LEDGER_MAX = 500

export class SpokenLedger {
  private m = new Map<string, number>()

  get(key: string): number {
    return this.m.get(key) ?? 0
  }

  set(key: string, n: number): void {
    this.m.delete(key)
    this.m.set(key, n)
    if (this.m.size > LEDGER_MAX) this.m.delete(this.m.keys().next().value as string)
  }

  close(keys: Iterable<string>): void {
    for (const k of keys) this.set(k, Number.POSITIVE_INFINITY)
  }
}

// An assistant message is named by its chat, the user message it follows and its place after it.
// That survives the text growing while it streams, and two replies anchored on the same user
// message (the fallback above) name the same messages.
export function messageKey(chatId: string, anchor: string, rel: number): string {
  return `${chatId}\u0000${anchor.trim()}\u0000${rel}`
}

export function findAnchor(entries: ReadEntry[], sentText: string, fallback: boolean): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'user' && (e.text ?? '').trim() === sentText.trim()) return i
  }
  if (!fallback) return -1
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind === 'message' && entries[i].role === 'user') return i
  }
  return -1
}

// The not-yet-spoken speech after the anchor, recorded in the ledger as it is returned.
export function newSpeech(
  entries: ReadEntry[],
  at: number,
  chatId: string,
  ledger: SpokenLedger,
  touched: Set<string>
): string[] {
  const anchor = entries[at].text ?? ''
  const out: string[] = []
  for (let i = at + 1; i < entries.length; i++) {
    const e = entries[i]
    if (e.kind !== 'message' || e.role !== 'assistant' || !e.text) continue
    const key = messageKey(chatId, anchor, i - at)
    const done = ledger.get(key)
    // Only the part above a `---` line is for hearing; the rest stays in the chat.
    const say = spokenPart(e.text)
    if (say.length > done) {
      ledger.set(key, say.length)
      touched.add(key)
      const piece = shapeForSpeech(say.slice(done))
      if (piece) out.push(piece)
    }
  }
  return out
}
