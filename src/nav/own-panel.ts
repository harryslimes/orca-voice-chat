// "Open voice nav in the sidebar": the Voice panel, whose Navigation section was voice-nav's own panel
// (plugin.openPanel), named by the words, before the model. Pure.
import type { NavNode } from './map-types.ts'
import { OWN_PLUGIN } from './voice-controls.ts'

const OWN_PANEL =
  /^(?:(?:open|show|bring up|go to|switch to|take me to)(?: me)? )?(?:the |my )?voice[ -]?nav(?:igation|igator)?(?: plugin)?(?: panel| sidebar)?(?: (?:in|on|into) (?:the )?(?:right |left )?(?:sidebar|side bar|side panel))?$/

const plain = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[.,!?;:"]+/g, ' ')
    .replace(/\b(?:um+|uh+|okay|ok|hey|orca|please|now|just|so|can you|could you)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export const OWN_PANEL_ID = 'voice'

/** The node that opens the Voice panel (its Navigation section), when the words ask for voice nav; null otherwise. */
export function ownPanelNode(utterance: string): NavNode | null {
  if (!OWN_PANEL.test(plain(utterance))) return null
  return {
    id: 'panel:voice-nav',
    kind: 'action',
    label: 'Voice panel',
    action: { type: 'host.call', method: 'plugin.openPanel', params: { pluginKey: OWN_PLUGIN, panelId: OWN_PANEL_ID }, done: 'Voice panel open' },
    source: 'live'
  }
}
