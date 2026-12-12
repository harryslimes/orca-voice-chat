// The panel <-> worker contract.
export type VoiceInfo = { id: string; backend: string; description: string }

declare module 'orca' {
  interface PluginRequests {
    'voices.list': { input: Record<string, never>; output: { voices: VoiceInfo[]; current: string; error?: string } }
    'voice.apply': { input: { voice: string }; output: { live: boolean } }
    'voice.toggle': { input: Record<string, never>; output: { on: boolean; message: string } }
    'voice.state': { input: Record<string, never>; output: { on: boolean; chat: string } }
  }
  interface PluginPanelEvents {
    'voice.state': { on: boolean; chat: string }
    // One user turn as the server hears it: `final` false while it is still being spoken (live
    // partials, when the server sends them), true once the turn is transcribed.
    'voice.heard': { itemId: string; text: string; final: boolean; at: number }
    'voice.hearing': { speaking: boolean }
    // A live line that never became a turn (the server dropped it as echo or noise).
    'voice.heard.dropped': { itemId: string }
  }
}
