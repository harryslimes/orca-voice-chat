// The decision servers Navigation can use, one per line in the `decisionServers` setting, like the voice
// servers in `servers`: `name = URL | key=value | ...`. Each server is one model, so the settings that
// depend on the model (protocol, menu style, options per menu, the confidence below which a pick is
// confirmed, and the API key variable) sit on its line. Pure: parsing and choosing only.

export type DecisionProtocol = 'jev' | 'openai-json'
export type DecisionMenu = 'nested' | 'flat'

export type DecisionServer = {
  name: string
  url: string
  protocol: DecisionProtocol
  /** nested: menus that each fit `options`, collapsed by usage. flat: one menu of the most used places. */
  menu: DecisionMenu
  /** Options per menu, controls included (1 to 256). */
  options: number
  /** A pick less sure than this asks first. 0 turns it off. */
  confirm: number
  /** The environment variable (or KEY= line in the key file) holding this server's API key; empty for the default. */
  key: string
}

export const DEFAULT_DECISION_OPTIONS = 52
export const DEFAULT_CONFIRM_BELOW = 0.6
export const MAX_DECISION_OPTIONS = 256

/** The seeds: the two decision servers on the GX10 (Qwen nested, GLiDE flat) and GLiDE-2B on a Mac under Flide
 *  (SETUP.md). Each is one model; GLiDE picks from one flat list. */
export const SEED_DECISION_SERVERS = [
  'GX10 Qwen4-35B Decision = http://100.73.210.77:8094/v1 | protocol=jev | menu=nested | options=52 | confirm=0.6',
  'GX10 GLiDE-2B (Flide) = http://100.73.210.77:8103/v1 | protocol=jev | menu=flat | options=52 | confirm=0.6',
  'Mac GLiDE-2B (Flide) = http://127.0.0.1:8103/v1 | protocol=jev | menu=flat | options=52 | confirm=0.6'
].join('\n')

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function protocolOf(v: string | undefined): DecisionProtocol {
  return v === 'jev' ? 'jev' : 'openai-json'
}

function menuOf(v: string | undefined): DecisionMenu {
  return v === 'flat' ? 'flat' : 'nested'
}

function optionsOf(v: string | undefined): number {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_DECISION_OPTIONS) : DEFAULT_DECISION_OPTIONS
}

function confirmOf(v: string | undefined): number {
  const n = Number(v)
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : DEFAULT_CONFIRM_BELOW
}

/** The servers in the setting's text, in order. A line without an http(s) URL is skipped; a repeated URL counts once. */
export function parseDecisionServers(text: string): DecisionServer[] {
  const out: DecisionServer[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const [head = '', ...fields] = line.split('|').map((s) => s.trim())
    const eq = head.indexOf('=')
    // An `=` inside the URL's query isn't a name separator: only one before the scheme is.
    const named = eq > 0 && !head.slice(0, eq).includes('://')
    const name = named ? head.slice(0, eq).trim() : ''
    const url = (named ? head.slice(eq + 1) : head).trim()
    if (!/^https?:\/\//i.test(url) || out.some((s) => s.url === url)) continue
    const opts = new Map<string, string>()
    for (const f of fields) {
      const i = f.indexOf('=')
      if (i > 0) opts.set(f.slice(0, i).trim().toLowerCase(), f.slice(i + 1).trim())
    }
    out.push({
      name: name || hostOf(url),
      url,
      protocol: protocolOf(opts.get('protocol')),
      menu: menuOf(opts.get('menu')),
      options: optionsOf(opts.get('options')),
      confirm: confirmOf(opts.get('confirm')),
      key: opts.get('key') ?? ''
    })
  }
  return out
}

/** The server Navigation uses: the one picked (by URL) while it is listed, else the first listed, else none. */
export function activeDecisionServer(picked: string, list: DecisionServer[]): DecisionServer | null {
  return list.find((s) => s.url === picked.trim()) ?? list[0] ?? null
}

/** The legacy single-server settings, read once to move them into the list. */
export type LegacyDecision = { url: string; protocol: string; options: number; confirm: number }

/** The list with the legacy server added first, or null when there is nothing to move: no URL, the built-in
 *  default URL (a fresh install keeps the seeds), or a URL already listed. */
export function migrateLegacyDecision(legacy: LegacyDecision, text: string): string | null {
  const url = legacy.url.trim()
  if (!/^https?:\/\//i.test(url) || url === LEGACY_DEFAULT_URL) return null
  if (parseDecisionServers(text).some((s) => s.url === url)) return null
  const line = `${hostOf(url)} (moved) = ${url} | protocol=${protocolOf(legacy.protocol)} | menu=nested | options=${optionsOf(String(legacy.options))} | confirm=${confirmOf(String(legacy.confirm))}`
  return text.trim() ? `${line}\n${text.trimEnd()}` : line
}

/** The default the old `decisionUrl` setting shipped with (a LiteLLM proxy on this machine). */
export const LEGACY_DEFAULT_URL = 'http://localhost:4000/v1'
