export * from './backend'
export { OutputPacer } from './pacer'
export { PwCatBackend, pwNode } from './pwcat'
export { Aec3Canceller, createAec3, type Aec3Stats } from './aec3'
import type { AudioBackend } from './backend'
import { PwCatBackend } from './pwcat'

// Linux/PipeWire is the only backend so far.
export function createAudioBackend(): AudioBackend {
  return new PwCatBackend()
}
