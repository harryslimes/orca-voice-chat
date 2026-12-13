// Pure helpers for the first-run path: what to say when no voice server is configured, how to
// accept a typed URL, and how to word the result of a connection test.

// Shown by the panel and in the notification when voice is switched on with no server set.
export const SETUP_MESSAGE = 'Add at least one voice server in the plugin settings (Voice servers)'

export function serverSetupError(server: string): string | null {
  return server.trim() ? null : SETUP_MESSAGE
}

// The realtime endpoint a person types in. Anything but ws/wss is a mistake worth naming here
// rather than a fetch error later (voicesUrl would quietly turn http into https).
export function parseServerUrl(input: string): { url: string } | { error: string } {
  const text = input.trim()
  if (!text) return { error: 'Enter the voice server URL' }
  let u: URL
  try {
    u = new URL(text)
  } catch {
    return { error: 'That is not a URL. Use the form wss://host:port/v1/realtime' }
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return { error: 'The URL must start with ws:// or wss://' }
  return { url: text }
}

// `status` is the HTTP status of GET /v1/audio/voices; `body` its parsed JSON, if it had any.
export function formatServerTest(status: number, body: unknown): { ok: boolean; message: string } {
  if (status < 200 || status >= 300) return { ok: false, message: `The server answered HTTP ${status}` }
  const voices = (body as { voices?: unknown } | null)?.voices
  if (!Array.isArray(voices)) return { ok: false, message: 'The server answered, but not with a voice list. Is this a voice server?' }
  return { ok: true, message: `Connected, ${voices.length} ${voices.length === 1 ? 'voice' : 'voices'}` }
}

export function formatServerTestError(err: unknown): { ok: false; message: string } {
  return { ok: false, message: `Can't reach the server: ${err instanceof Error ? err.message : String(err)}` }
}
