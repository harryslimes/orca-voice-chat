// The mics and speakers on this machine, for the panel's pickers, and the names to show for the
// ones in use. Linux only for now (PipeWire through pactl); elsewhere the lists are empty and the
// settings' free text is the way to choose.
import { execFile } from 'node:child_process'

import type { Device } from './protocol'
export type { Device }
export type DeviceLists = { inputs: Device[]; outputs: Device[] }

function pactl(args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile('pactl', args, { timeout: 5000 }, (err, stdout) => (err && !stdout ? reject(err) : resolve(stdout)))
  )
}

// `pactl --format=json list sources|sinks`, minus monitors (a speaker's loopback, not a mic).
export function parseDevices(json: string): Device[] {
  let rows: unknown
  try {
    rows = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  return rows.flatMap((r: { name?: unknown; description?: unknown }) =>
    typeof r?.name === 'string' && !r.name.endsWith('.monitor')
      ? [{ name: r.name, description: typeof r.description === 'string' && r.description ? r.description : r.name }]
      : []
  )
}

export async function listDevices(platform = process.platform): Promise<DeviceLists> {
  if (platform !== 'linux') return { inputs: [], outputs: [] }
  const get = async (kind: 'sources' | 'sinks') => {
    try {
      return parseDevices(await pactl(['--format=json', 'list', kind]))
    } catch {
      return []
    }
  }
  const [inputs, outputs] = await Promise.all([get('sources'), get('sinks')])
  return { inputs, outputs }
}

// What the panel shows for the devices in use: their descriptions when known.
export async function describeDevices(inUse: { input: string | null; output: string | null }): Promise<{ mic: string; speaker: string }> {
  const { inputs, outputs } = await listDevices()
  const name = (list: Device[], n: string | null) => (n ? (list.find((d) => d.name === n)?.description ?? n) : 'system default')
  return { mic: name(inputs, inUse.input), speaker: name(outputs, inUse.output) }
}
