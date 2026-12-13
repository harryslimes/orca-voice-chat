// The plugin's list of voice servers, for quick switching: one per line in the `servers` setting,
// either a bare URL or `name = URL`. Blank lines and lines starting with # are skipped.
export type ServerEntry = { name: string; url: string }

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export function parseServerList(text: string): ServerEntry[] {
  const out: ServerEntry[] = []
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    // An `=` inside the URL's query isn't a name separator: only one before the scheme is.
    const named = eq > 0 && !line.slice(0, eq).includes('://')
    const name = named ? line.slice(0, eq).trim() : ''
    const url = (named ? line.slice(eq + 1) : line).trim()
    if (!/^wss?:\/\//i.test(url)) continue
    if (out.some((e) => e.url === url)) continue
    out.push({ name: name || hostOf(url), url })
  }
  return out
}

// The list with `url` added at the end (no-op when it's already there).
export function withServer(text: string, url: string, name = ''): string {
  if (parseServerList(text).some((e) => e.url === url)) return text
  const line = name ? `${name} = ${url}` : url
  return text.trim() ? `${text.trimEnd()}\n${line}` : line
}

// The server voice uses: the one picked (the serverUrl setting) while it's listed, else the first
// listed. A picked server with no list at all (set before there was a list) still counts.
export function activeServer(picked: string, list: ServerEntry[]): string {
  if (list.some((e) => e.url === picked)) return picked
  return list[0]?.url ?? picked.trim()
}
