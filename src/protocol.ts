// The panel <-> worker contract.
export type VoiceInfo = { id: string; backend: string; description: string }
// `chat`: where the next turn goes. `mode`: follow the focused workspace or stay pinned. `notice`:
// why the target didn't follow focus (e.g. the focused workspace has no chat).
// `stt`: the speech-to-text model the server reports it is using; `sttNotice`: why a requested one is not.
export type VoiceState = {
  on: boolean
  chat: string
  // The target chat's session id: tells a switch to another chat from a rename.
  chatId?: string
  // The workspace the chat is in, as the sidebar names it.
  workspace?: string
  aec?: boolean
  mode?: 'follow' | 'pinned'
  notice?: string
  stt?: string
  sttNotice?: string
  // A reply's speech is kept to play again; `replaying` while it plays.
  canReplay?: boolean
  replaying?: boolean
  // The devices in use, as the panel names them.
  mic?: string
  speaker?: string
  // The next turn is a navigation command (armed by "Orca." or the nav key).
  navArmed?: boolean
  // Sticky command mode: every turn is navigation until it is left.
  commandMode?: boolean
}
export type Device = { name: string; description: string }
export type SttModel = { id: string; description: string; available: boolean }
export type BackendInfo = { id: string; name: string; available: boolean; default_voice: string; voices: number }

declare module 'orca' {
  interface PluginRequests {
    'voices.list': { input: Record<string, never>; output: { voices: VoiceInfo[]; backends: BackendInfo[]; current: string; error?: string } }
    // `current` is the setting ('' = the server's default); `default` the id the server would use then.
    'stt.list': { input: Record<string, never>; output: { models: SttModel[]; default: string; current: string; error?: string } }
    'stt.apply': { input: { model: string }; output: { live: boolean } }
    // Tests the saved serverUrl by fetching its /v1/audio/voices.
    'server.test': { input: Record<string, never>; output: { ok: boolean; message: string } }
    'voice.talk': { input: Record<string, never>; output: { message: string } }
    'voice.apply': { input: { voice: string }; output: { live: boolean } }
    // Plays the last reply's speech again, or stops a replay that is playing.
    'voice.replay': { input: Record<string, never>; output: { message: string } }
    // The mics and speakers here (empty lists where they can't be listed: not Linux).
    'devices.list': { input: Record<string, never>; output: { inputs: Device[]; outputs: Device[] } }
    'voice.toggle': { input: Record<string, never>; output: { on: boolean; message: string } }
    // `aec`: the session's echo canceller is running (off when the setting is off or it failed to load).
    'voice.state': { input: Record<string, never>; output: VoiceState }
  }
  interface PluginPanelEvents {
    'voice.state': VoiceState
    // One user turn as the server hears it: `final` false while it is still being spoken (live
    // partials, when the server sends them), true once the turn is transcribed.
    'voice.heard': { itemId: string; text: string; final: boolean; at: number }
    'voice.hearing': { speaking: boolean }
    // A live line that never became a turn (the server dropped it as echo or noise).
    'voice.heard.dropped': { itemId: string }
    // The turn went to this chat.
    'voice.heard.sent': { itemId: string; chatId: string; chat: string; workspace?: string }
  }
}
