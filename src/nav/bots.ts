// A bot's workspace: Orca keeps each bot in a folder under its Bots group (`~/.orca/bots/<bot>`, or
// `<data>/orca/bots/<bot>`). Opening that workspace shows the bot's Home chat, so "home chat" goes there
// when no chat of the map is titled Home (a paired server's chats are not read). Pure.

/** Whether a workspace is a bot's: a folder workspace whose folder sits right under a `bots` folder. */
export function isBotWorkspace(w: { kind?: string | null; path?: string | null }): boolean {
  return w.kind === 'folder' && !!w.path && /[\\/]bots[\\/][^\\/]+[\\/]?$/.test(w.path)
}

/** The hint word the map gives a bot's workspace leaf (map.ts), and home chats look for (shortcut.ts). */
export const BOT_HINT = 'bot home chat'
