import { assert, test } from 'orca/testing'
import { detectSystemEchoCancel, echoCancelNodes, isEchoCancelNode, parseModules } from './echo-cancel'

// `pactl list short modules` from a PipeWire box: config-loaded modules print their config across
// lines, comments and all.
const PIPEWIRE = [
  '1\tlibpipewire-module-rt\t{',
  '            nice.level    = -11',
  '            #rt.time.soft = -1',
  '        }\t',
  '17\tlibpipewire-module-access\t{',
  '            # node.name = "echo-cancel-source" in a comment means nothing',
  '        }\t',
  '24\tlibpipewire-module-echo-cancel\t{',
  '            library.name  = aec/libspa-aec-webrtc',
  '            capture.props = {',
  '                node.name = "capture.room-aec"',
  '            }',
  '            source.props = {',
  '                node.name = "room-aec-mic"',
  '                node.description = "Room mic (echo cancelled)"',
  '            }',
  '            sink.props = { node.name = "room-aec-speaker" }',
  '        }\t',
  '536870913\tmodule-device-manager\t\t'
].join('\n')

const PULSE = [
  '0\tmodule-device-restore\t\t',
  '22\tmodule-echo-cancel\taec_method=webrtc source_master=alsa_input.usb-mic source_name=mic_ec sink_name="speaker_ec"\t',
  '23\tmodule-echo-cancel\taec_method=webrtc\t'
].join('\n')

test('modules: multi-line PipeWire config blocks stay with their module', () => {
  const mods = parseModules(PIPEWIRE)
  assert.deepEqual(
    mods.map((m) => m.name),
    ['libpipewire-module-rt', 'libpipewire-module-access', 'libpipewire-module-echo-cancel', 'module-device-manager']
  )
  assert.ok(mods[2].args.includes('room-aec-mic'))
})

test('nodes: PipeWire echo-cancel names from its props, defaults too; commented lines ignored', () => {
  const nodes = echoCancelNodes(parseModules(PIPEWIRE))
  assert.ok(nodes.includes('room-aec-mic') && nodes.includes('room-aec-speaker'))
  assert.ok(nodes.includes('echo-cancel-source'), 'the defaults, for a module that names nothing')
  assert.equal(echoCancelNodes(parseModules(PIPEWIRE.replace(/24\tlibpipewire-module-echo-cancel/, '24\tlibpipewire-module-loopback'))).length, 0)
})

test('nodes: PulseAudio source_name/sink_name, quoted or not', () => {
  const nodes = echoCancelNodes(parseModules(PULSE))
  assert.deepEqual(nodes, ['mic_ec', 'speaker_ec'])
})

test('nodes: a filter-chain counts only when it does AEC', () => {
  const chain = (body: string) => echoCancelNodes(parseModules(`30\tlibpipewire-module-filter-chain\t{\n${body}\n}\t`))
  assert.deepEqual(chain('label = highpass\nnode.name = "chain-mic"'), [])
  assert.deepEqual(chain('filter.graph = { nodes = [ { type = builtin label = aec } ] }\ncapture.props = { node.name = "chain-mic" }'), ['chain-mic'])
  assert.deepEqual(chain('filter.graph = { label = rnnoise }\ncapture.props = { node.name = "denoised" }'), [])
})

test('a node is cancelled if a module made it or its name says so (PulseAudio\'s default naming)', () => {
  assert.ok(isEchoCancelNode('mic_ec', ['mic_ec']))
  assert.ok(isEchoCancelNode('alsa_input.usb-mic.echo-cancel', []))
  assert.ok(!isEchoCancelNode('alsa_input.usb-SteelSeries_Arctis_7_-00.mono-fallback', ['mic_ec']))
})

function pactl(out: Record<string, string | Error>) {
  const calls: string[] = []
  return {
    calls,
    run: async (args: string[]) => {
      const key = args.join(' ')
      calls.push(key)
      const v = out[key]
      if (v === undefined || v instanceof Error) throw v ?? new Error(`unexpected pactl ${key}`)
      return v
    }
  }
}

test('detect: the mic routed through the canceller wins; the defaults are asked only when nothing matched', async () => {
  const p = pactl({ 'list short modules': PULSE })
  assert.deepEqual(await detectSystemEchoCancel({ source: 'mic_ec', sink: 'alsa_output.hdmi' }, p.run), { node: 'mic_ec', direction: 'mic' })
  assert.deepEqual(p.calls, ['list short modules'])

  const q = pactl({ 'list short modules': PULSE, 'get-default-source': 'alsa_input.usb-mic\n', 'get-default-sink': 'speaker_ec\n' })
  assert.deepEqual(await detectSystemEchoCancel({ source: null, sink: null }, q.run), { node: 'speaker_ec', direction: 'speaker' })
  assert.deepEqual(q.calls.sort(), ['get-default-sink', 'get-default-source', 'list short modules'])
})

test('detect: nothing found, or pactl missing or failing, means none (AEC3 stays on)', async () => {
  assert.equal(await detectSystemEchoCancel({ source: 'alsa_input.usb-mic', sink: 'alsa_output.hdmi' }, pactl({ 'list short modules': PIPEWIRE }).run), null)
  assert.equal(await detectSystemEchoCancel({ source: null, sink: null }, pactl({}).run), null)
  assert.equal(
    await detectSystemEchoCancel({ source: 'x', sink: 'y' }, async () => Promise.reject(Object.assign(new Error('spawn pactl ENOENT'), { code: 'ENOENT' }))),
    null
  )
})
