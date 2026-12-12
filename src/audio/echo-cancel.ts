// A system echo canceller already on the path (Linux): PipeWire's echo-cancel module, PulseAudio's
// module-echo-cancel, or a filter-chain doing AEC. Capturing from its cancelled source and then
// running AEC3 as well cancels twice: the second pass sees almost no echo, adapts to the first
// one's residue and mostly adds distortion. So when the mic is such a node, ours stays off.
//
// One `pactl list short modules` (plus `get-default-source`/`-sink` when no device was matched),
// with a short timeout; anything that fails means "none found", which keeps AEC3 on, the safe
// side.
import { execFile } from 'node:child_process'

export type SystemEchoCancel = { node: string; direction: 'mic' | 'speaker' }

export type PactlModule = { name: string; args: string }

export type PactlRun = (args: string[]) => Promise<string>

const realRun: PactlRun = (args) =>
  new Promise((resolve, reject) =>
    execFile('pactl', args, { timeout: 1500 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  )

// `pactl list short modules` is "index<TAB>name<TAB>args", but PipeWire's own modules print their
// config block as args, across many lines; a new module starts only where a line opens with
// "<digits><TAB>".
export function parseModules(text: string): PactlModule[] {
  const mods: PactlModule[] = []
  for (const line of text.split('\n')) {
    const m = /^(\d+)\t([^\t]*)\t?(.*)$/.exec(line)
    if (m) mods.push({ name: m[2], args: m[3] })
    else if (mods.length) mods[mods.length - 1].args += '\n' + line
  }
  return mods
}

const EC_WORDS = /echo[-_ .]?cancel|\baec\b/i

// Node names the echo-cancelling modules create.
export function echoCancelNodes(mods: PactlModule[]): string[] {
  const names: string[] = []
  for (const { name, args } of mods) {
    // Commented-out config lines say nothing about what is running.
    const live = args
      .split('\n')
      .map((l) => l.replace(/#.*$/, ''))
      .join('\n')
    const isEc = /echo-cancel/i.test(name) || (/filter-chain/i.test(name) && EC_WORDS.test(live))
    if (!isEc) continue
    for (const m of live.matchAll(/node\.name\s*=\s*"?([^"\s}]+)"?/g)) names.push(m[1])
    for (const m of live.matchAll(/\b(?:source|sink)_name=("?)([^"\s]+)\1/g)) names.push(m[2])
    // PipeWire's defaults, for a module loaded without naming its nodes.
    if (/libpipewire-module-echo-cancel/.test(name)) names.push('echo-cancel-source', 'echo-cancel-sink')
  }
  return [...new Set(names)]
}

// PulseAudio names its nodes "<master>.echo-cancel" by default, so the name alone is evidence too.
export function isEchoCancelNode(node: string, known: string[]): boolean {
  return known.includes(node) || /echo[-_.]?cancel/i.test(node)
}

export async function detectSystemEchoCancel(
  devices: { source: string | null; sink: string | null },
  run: PactlRun = realRun
): Promise<SystemEchoCancel | null> {
  const orDefault = (node: string | null, which: 'source' | 'sink') =>
    node ? Promise.resolve(node) : run([`get-default-${which}`]).then((s) => s.trim() || null, () => null)
  const [modules, source, sink] = await Promise.all([
    run(['list', 'short', 'modules']).then(parseModules, () => [] as PactlModule[]),
    orDefault(devices.source, 'source'),
    orDefault(devices.sink, 'sink')
  ])
  const known = echoCancelNodes(modules)
  if (source && isEchoCancelNode(source, known)) return { node: source, direction: 'mic' }
  if (sink && isEchoCancelNode(sink, known)) return { node: sink, direction: 'speaker' }
  return null
}
