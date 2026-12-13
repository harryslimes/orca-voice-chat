// A workspace opened with no chat in it (the setting openWithoutChat): just open it (the default), offer
// a new chat ("Start a chat there?", a yes runs it), or start one. Pure: the worker does the host calls.
export type OpenChat = 'open' | 'offer' | 'start'

/** The setting's value, read as one of the three; anything else is the default, just open. */
export function openChatMode(v: unknown): OpenChat {
  return v === 'offer' || v === 'start' ? v : 'open'
}

/** A workspace has no chat when its tabs list no chat tab. Unknown tabs (null) count as having one: nothing is offered. */
export const hasNoChat = (tabs: { tabs: { kind: string }[] } | null): boolean => !!tabs && !tabs.tabs.some((t) => t.kind === 'chat')
