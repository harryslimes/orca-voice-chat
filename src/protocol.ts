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
  }
}
