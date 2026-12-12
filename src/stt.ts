// Speech-to-text model choice: the pure parts (parsing what the server lists, wording the notices).
import type { SttModel } from './protocol'

export type SttList = { models: SttModel[]; default: string; error?: string }

// An older server has no such endpoint. That is not a failure worth a red error: the picker just
// has nothing to offer, and says so.
export const NO_STT_CHOICE = "This server doesn't offer a choice of speech-to-text models"

// `status` is the HTTP status; `body` whatever the server sent (not trusted: a proxy's HTML error
// page or a half-deployed server must degrade to an empty list, never throw).
export function parseSttModels(status: number, body: unknown): SttList {
  if (status === 404 || status === 405) return { models: [], default: '', error: NO_STT_CHOICE }
  if (status < 200 || status >= 300) return { models: [], default: '', error: `Can't load speech-to-text models: HTTP ${status}` }
  const raw = (body as { data?: unknown; default?: unknown } | null) ?? {}
  if (!Array.isArray(raw.data)) return { models: [], default: '', error: "Can't load speech-to-text models: unexpected reply" }
  const models: SttModel[] = []
  for (const m of raw.data as Record<string, unknown>[]) {
    if (!m || typeof m.id !== 'string' || !m.id) continue
    models.push({
      id: m.id,
      description: typeof m.description === 'string' ? m.description : '',
      // Only an explicit false disables: a server that doesn't health-check says nothing.
      available: m.available !== false
    })
  }
  const fromFlag = (raw.data as Record<string, unknown>[]).find((m) => m && m.default === true)?.id
  const def = typeof raw.default === 'string' ? raw.default : typeof fromFlag === 'string' ? fromFlag : ''
  return { models, default: def, ...(models.length ? {} : { error: NO_STT_CHOICE }) }
}

// The only two error codes about model choice. `err` is the event's `error` object, or the event
// itself for a server that puts the fields at the top level. `requested` is what we last asked for,
// since an unknown-model error may not say which id it was.
export function sttErrorNotice(err: Record<string, unknown> | undefined, requested: string): string | null {
  const id = typeof err?.param === 'string' && err.param ? err.param : requested
  if (err?.code === 'unknown_transcription_model') return `The server doesn't know the speech-to-text model "${id}"`
  if (err?.code === 'transcription_model_failed') return `Speech-to-text model "${id}" failed; the server default is in use`
  return null
}

// The model the server says it is using, from session.created / session.updated.
export function sttModelInUse(ev: Record<string, any>): string {
  const m = ev.session?.audio?.input?.transcription?.model
  return typeof m === 'string' ? m : ''
}
