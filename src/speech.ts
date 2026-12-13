// Turns an agent's markdown reply into something worth hearing. Code, tables,
// URLs and paths read aloud character by character are noise; the chat window
// still shows them in full.
//
// The split with the voice server: this handles document structure, which only the plugin knows
// is an agent's markdown (code, tables, links, paths, list and heading markers, the `---` cut).
// How plain text is said (symbols, emoji, ellipses, numbers, units, abbreviations) is the voice
// server's job, per TTS engine; nothing here second-guesses it.

const FENCE = /```[\s\S]*?(```|$)/g
const LINK = /\[([^\]]+)\]\([^)]+\)/g
const URL = /\bhttps?:\/\/\S+/g
const INLINE_CODE = /`([^`]*)`/g
const PATHISH = /(?:~|\.{1,2})?(?:\/[\w.@-]+){2,}\/?(?::\d+)?/g

export function shapeForSpeech(markdown: string): string {
  let text = markdown.replace(FENCE, ' ')
  text = text
    .split('\n')
    .filter((line) => !/^\s*\|/.test(line)) // table rows
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '') // headings
        .replace(/^\s*>\s?/, '') // quotes
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '') // list markers
    )
    .join('\n')
  text = text
    .replace(LINK, '$1')
    .replace(URL, ' ')
    .replace(INLINE_CODE, (_m, inner: string) =>
      inner.length <= 32 && !inner.includes('/') ? inner : ' '
    )
    .replace(PATHISH, (p) => {
      const last = p.replace(/\/$/, '').replace(/:\d+$/, '').split('/').pop() ?? ''
      return last
    })
    .replace(/\*\*|__|~~/g, '')
    .replace(/(^|\s)[*_](\S[^*_]*\S|\S)[*_](?=\s|[.,;:!?]|$)/g, '$1$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
  // A line break mid-sentence would make TTS pause oddly; keep paragraph breaks as sentence ends.
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (/[.!?:;]$/.test(l) ? l : `${l}.`))
    .join(' ')
    .trim()
}

// The agent marks where speech ends with a line holding only `---` (a markdown rule); what is
// above it is said, the rest is for reading. No line: all of it is said.
export function spokenPart(markdown: string): string {
  const m = /^[ \t]*-{3,}[ \t]*$/m.exec(markdown)
  return m ? markdown.slice(0, m.index) : markdown
}
