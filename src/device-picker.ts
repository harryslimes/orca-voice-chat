// Pure, so the panel (which can't load node modules) can use it.
import type { Device } from './protocol'

// A setting's value as a picker option. It is part of a device name ("Arctis"), matched the way
// the audio backend matches it, so the picker shows the device it actually picks. Only a name
// that matches nothing listed is kept as an option of its own, so it isn't lost.
export function pickerValue(setting: string, devices: Device[]): { value: string; custom: boolean } {
  if (!setting) return { value: '', custom: false }
  const m = setting.toLowerCase()
  const hit = devices.find((d) => d.name === setting) ?? devices.find((d) => d.name.toLowerCase().includes(m))
  return hit ? { value: hit.name, custom: false } : { value: setting, custom: true }
}
