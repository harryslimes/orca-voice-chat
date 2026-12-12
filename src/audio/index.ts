export * from './backend'
export { OutputPacer } from './pacer'
export { PwCatBackend, pwNode } from './pwcat'
export { CpalBackend } from './cpal'
export { Aec3Canceller, createAec3, type Aec3Stats } from './aec3'
import type { AudioBackend } from './backend'
import { CpalBackend } from './cpal'
import { PwCatBackend } from './pwcat'

export type BackendKind = 'pwcat' | 'cpal'

// Linux keeps pw-cat (PipeWire's own client: its device names, no binary to ship or trust);
// everywhere else the cpal sidecar. ORCA_VOICE_AUDIO_BACKEND=cpal|native or pwcat|pipewire
// overrides, so the native path can be tried on Linux too.
export function chooseBackend(platform: string = process.platform, env: Record<string, string | undefined> = process.env): BackendKind {
  const want = (env.ORCA_VOICE_AUDIO_BACKEND ?? '').trim().toLowerCase()
  if (want === 'cpal' || want === 'native') return 'cpal'
  if (want === 'pwcat' || want === 'pw-cat' || want === 'pipewire') return 'pwcat'
  return platform === 'linux' ? 'pwcat' : 'cpal'
}

export function createAudioBackend(opts: { kind?: BackendKind; log?: (line: string) => void } = {}): AudioBackend {
  return (opts.kind ?? chooseBackend()) === 'cpal' ? new CpalBackend({ log: opts.log }) : new PwCatBackend()
}
