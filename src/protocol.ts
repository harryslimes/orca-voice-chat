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
  // Custom recording commands (experimental): a recording in progress, the command that applies where voice is
  // aimed (null: none), and how the last recording went.
  recording?: { label: string; stopPhrase: string; maxSeconds: number } | null
  recordCommand?: { label: string; startPhrase: string; stopPhrase: string } | null
  recordNote?: { ok: boolean; text: string } | null
}
export type Device = { name: string; description: string }
export type SttModel = { id: string; description: string; available: boolean }
export type BackendInfo = { id: string; name: string; available: boolean; default_voice: string; voices: number }

// Speaker verification ("Only respond to my voice"), as the server offers it.
export type SpeakerCaps = { available: boolean; minEnrolSeconds: number }
export type SpeakerPurpose = 'enrol' | 'test'
export type SpeakerQuality = 'good' | 'too_short' | 'noisy'
export type SpeakerEnrolResult = { profileId: string; seconds: number; quality: SpeakerQuality; message: string }
// `threshold` is null when the server doesn't say what its cut-off is.
export type SpeakerVerifyResult = { match: boolean; score: number; threshold: number | null }
// The panel's view: whether the server offers it, the stored profile, and whether a take is running.
export type SpeakerState = {
  available: boolean
  minEnrolSeconds: number
  enrolSeconds: number
  testSeconds: number
  profileId: string
  // The server still has the profile (false when it was deleted there).
  saved: boolean
  filterOn: boolean
  recording: SpeakerPurpose | null
}
// How a take ended: a profile was enrolled (with its quality), or a clip was tested, or it failed.
export type SpeakerResult =
  | { purpose: 'enrol'; ok: true; quality: SpeakerQuality; message: string; seconds: number }
  | { purpose: 'test'; ok: true; match: boolean; score: number; threshold: number | null }
  | { purpose: SpeakerPurpose; ok: false; error: string }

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
    // Speaker verification: the state, and starting an enrolment or a test take (its result comes as
    // a 'speaker.result' event, once the recording is done).
    'speaker.state': { input: { refresh?: boolean }; output: SpeakerState }
    'speaker.record': { input: { purpose: SpeakerPurpose }; output: { ok: boolean; message: string } }
    'speaker.stop': { input: Record<string, never>; output: { ok: boolean } }
    'speaker.delete': { input: Record<string, never>; output: { ok: boolean; message: string } }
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
    // A take in progress: `elapsed` and `total` in milliseconds.
    'speaker.progress': { purpose: SpeakerPurpose; elapsed: number; total: number }
    'speaker.result': SpeakerResult
    // The server dropped a segment as someone else's voice; `score` is how far it was from the profile.
    'speaker.rejected': { score: number }
  }
}
