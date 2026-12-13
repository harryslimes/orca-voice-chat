// Replay: say the chat's last reply again, from its text. The reply may never have been spoken
// (voice was off, focus had moved, the turn was typed), so the audio that played is no use; the
// spoken part of the chat's newest assistant message is synthesised afresh.
import type { ReadEntry } from './reply'
import { shapeForSpeech, spokenPart } from './speech'

// What replay says: the part above `---` of the newest assistant message, shaped for speech.
// Empty when the chat has no reply yet (or nothing in it worth saying).
export function lastReplySpeech(entries: ReadEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (e.kind === 'message' && e.role === 'assistant' && e.text?.trim()) return shapeForSpeech(spokenPart(e.text))
  }
  return ''
}

// Pieces to synthesise one after another, so the first can play while the next is made. Split at
// sentence ends; a piece only goes past `max` when one sentence is longer.
export function speechPieces(text: string, max = 300): string[] {
  const sentences = text.match(/[^.!?]+(?:[.!?]+["')\]]*|$)\s*/g) ?? []
  const out: string[] = []
  let cur = ''
  for (const s of sentences) {
    if (cur && (cur + s).length > max) {
      out.push(cur.trim())
      cur = ''
    }
    cur += s
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}
