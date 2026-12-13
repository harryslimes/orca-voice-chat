// Pure, so the panel (which can't load node modules) can use it.
import type { Device } from './protocol'

// A setting's value as a picker option: an exact device name is that device; anything else
// (a partial name typed in Settings) is kept as its own option so choosing nothing loses nothing.
export function pickerValue(setting: string, devices: Device[]): { value: string; custom: boolean } {
  if (!setting) return { value: '', custom: false }
  return { value: setting, custom: !devices.some((d) => d.name === setting) }
}
