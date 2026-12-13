// The Voice panel's controls, by voice ("Orca, pin to this chat", "mute speech"): the same settings and
// switches the panel has, run in-process. They used to be voice-chat commands that voice-nav ran through
// `commands.execute`; navigation is now part of voice-chat, so the map offers them itself and runs them
// with a direct call (runVoiceControl). The titles are the palette titles of the same commands in
// orca-plugin.json (voice-controls.test.ts keeps them in step), so the words the model matches are unchanged.
import type { NavAction, SnapCommand } from './map-types.ts'

/** This plugin's id. Its other commands are never offered: they are keys and toggles, not places. */
export const OWN_PLUGIN = 'local.voice-chat'

export type VoiceControl = 'pinOn' | 'pinOff' | 'voiceOn' | 'voiceOff' | 'pushToTalk' | 'openMic' | 'patienceSnappy' | 'patienceNormal' | 'patiencePatient' | 'muteSpeech' | 'unmuteSpeech' | 'openPanel'

export const VOICE_CONTROLS: { control: VoiceControl; title: string }[] = [
  { control: 'pinOn', title: 'Voice panel: pin to new chat (Pin to <chat>: keep voice on this chat, e.g. pin to new chat in <workspace>; stop following focus)' },
  { control: 'pinOff', title: "Voice panel: follow focus (unpin; voice talks to the focused workspace's chat)" },
  { control: 'voiceOn', title: 'Voice panel: turn voice on (start talking by voice)' },
  { control: 'voiceOff', title: 'Voice panel: turn voice off (stop listening)' },
  { control: 'pushToTalk', title: 'Voice panel: push to talk (press a key to talk)' },
  { control: 'openMic', title: 'Voice panel: open mic (automatic turn taking, no key)' },
  { control: 'patienceSnappy', title: 'Voice panel: patience snappy (answer fast, may cut me off)' },
  { control: 'patienceNormal', title: 'Voice panel: patience normal' },
  { control: 'patiencePatient', title: 'Voice panel: patience patient (wait through pauses)' },
  { control: 'muteSpeech', title: 'Voice panel: mute speech (stop reading replies aloud)' },
  { control: 'unmuteSpeech', title: 'Voice panel: unmute speech (read replies aloud again)' },
  { control: 'openPanel', title: 'Voice panel: show the Voice panel (the voice controls in the right sidebar)' }
]

/** The palette id of a control's command ("plugin:local.voice-chat/voice-chat.pinOn"): the map node is `cmd:` + this. */
export const controlCommandId = (control: VoiceControl): string => `plugin:${OWN_PLUGIN}/voice-chat.${control}`

const BY_COMMAND = new Map(VOICE_CONTROLS.map((c) => [controlCommandId(c.control), c.control]))

/** The in-process action for one of this plugin's palette commands, when it is a Voice panel control; else null. */
export function voiceControlAction(commandId: string): NavAction | null {
  const control = BY_COMMAND.get(commandId)
  return control ? { type: 'voice.control', control } : null
}

/** The host's command list with every Voice panel control in it: Orca may list them as not callable, or not at all. */
export function withVoiceControls(commands: SnapCommand[] | undefined): SnapCommand[] | undefined {
  if (!commands) return commands
  const have = new Set(commands.map((c) => c.id))
  const missing = VOICE_CONTROLS.filter((c) => !have.has(controlCommandId(c.control)))
  return [...commands, ...missing.map((c): SnapCommand => ({ id: controlCommandId(c.control), title: c.title, source: 'plugin', pluginKey: OWN_PLUGIN, callable: false }))]
}

let runner: ((control: VoiceControl) => Promise<string>) | null = null

/** voice-chat's worker gives the controls' implementations (the Voice panel commands) once, at activation. */
export function setVoiceControlRunner(run: (control: VoiceControl) => Promise<string>): void {
  runner = run
}

/** Runs a control and returns what it said ("Speech muted"). */
export async function runVoiceControl(control: VoiceControl): Promise<string> {
  if (!runner) throw new Error('the Voice panel controls are not available')
  return runner(control)
}
