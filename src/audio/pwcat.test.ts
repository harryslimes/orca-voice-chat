import { assert, test } from 'orca/testing'
import { PwCatBackend } from './pwcat'
import type { EchoCanceller } from './backend'
import type { SystemEchoCancel } from './echo-cancel'
import { FakeClock, fakeSpawn } from './fakes'

const RATE = 24000
const FRAME = 960 // 20 ms of PCM16 mono at 24 kHz

async function setup(aec?: EchoCanceller, systemAec: SystemEchoCancel | null = null) {
  const clock = new FakeClock()
  const { spawn, procs } = fakeSpawn()
  const resolve = async (kind: 'sources' | 'sinks', match: string) => (match ? `${kind}-${match}` : null)
  const backend = new PwCatBackend({ clock, spawn, resolve, detectEchoCancel: async () => systemAec })
  const mic: Buffer[] = []
  const ended: string[] = []
  backend.on('mic', (f) => mic.push(f))
  backend.on('ended', (r) => ended.push(r))
  const devices = await backend.start({ rate: RATE, device: 'Arctis', aec })
  const rec = procs[0]
  const out = () => procs.filter((p) => p.direction === 'playback')
  return { clock, backend, procs, rec, out, mic, ended, devices }
}

test('both directions target the matched device; the speaker opens on first audio', async () => {
  const { rec, out, devices, backend } = await setup()
  assert.deepEqual(devices, { input: 'sources-Arctis', output: 'sinks-Arctis' })
  assert.equal(rec.direction, 'record')
  assert.ok(rec.args.join(' ').includes('--target sources-Arctis'))
  assert.equal(out().length, 0)
  backend.play(Buffer.alloc(FRAME * 10))
  assert.equal(out().length, 1)
  const args = out()[0].args.join(' ')
  assert.ok(args.includes('--playback --raw --rate 24000 --channels 1 --format s16 --latency 20ms --target sinks-Arctis'), args)
})

test('flush keeps the player running; the next reply goes to the same process', async () => {
  const { clock, backend, out } = await setup()
  backend.play(Buffer.alloc(RATE * 2))
  clock.advance(200)
  const player = out()[0]
  const before = player.bytes()
  assert.ok(backend.flush() > 0)
  clock.advance(500)
  assert.equal(player.bytes(), before, 'nothing queued survives the flush')
  assert.deepEqual(player.killed, [], 'barge-in no longer kills the player')
  backend.play(Buffer.alloc(FRAME * 4))
  assert.equal(out().length, 1)
  assert.ok(player.bytes() > before)
})

test('a player that died is replaced, but not more than once a second', async () => {
  const { clock, backend, out } = await setup()
  backend.play(Buffer.alloc(FRAME * 4))
  out()[0].exit(1)
  clock.advance(100)
  backend.play(Buffer.alloc(FRAME * 4))
  assert.equal(out().length, 1, 'within a second of the last spawn: audio dropped, no respawn')
  clock.advance(1000)
  backend.play(Buffer.alloc(FRAME * 4))
  assert.equal(out().length, 2)
  assert.ok(out()[1].bytes() > 0)
})

test('a full pipe pauses output until it drains', async () => {
  const { clock, backend, out } = await setup()
  backend.play(Buffer.alloc(FRAME))
  const player = out()[0]
  clock.advance(100)
  player.full = true
  backend.play(Buffer.alloc(RATE * 2))
  const stuck = player.bytes()
  clock.advance(300)
  assert.equal(player.bytes(), stuck)
  player.drain()
  assert.ok(player.bytes() > stuck)
})

test('mic audio comes out in whole frames, through the AEC; the AEC sees exactly what was played', async () => {
  const rendered: Buffer[] = []
  const aec: EchoCanceller = {
    render: (f) => rendered.push(Buffer.from(f)),
    capture: (f) => Buffer.from(f.map((b) => b ^ 0xff)),
    close: () => rendered.push(Buffer.from('closed'))
  }
  const { clock, backend, rec, mic, out } = await setup(aec)
  rec.data(Buffer.alloc(FRAME + 100))
  rec.data(Buffer.alloc(FRAME * 2 - 100))
  assert.equal(mic.length, 3)
  for (const f of mic) {
    assert.equal(f.length, FRAME)
    assert.ok(f.every((b) => b === 0xff), 'the frame went through capture()')
  }
  backend.play(Buffer.alloc(FRAME * 7, 7))
  clock.advance(1000)
  assert.ok(Buffer.concat(rendered).equals(Buffer.concat(out()[0].written)))
  backend.stop()
  assert.equal(rendered.at(-1)?.toString(), 'closed')
})

test('the mic dying ends the session once; stop() is quiet and kills both', async () => {
  const a = await setup()
  a.rec.exit(1)
  a.rec.exit(1)
  assert.deepEqual(a.ended, ['Microphone stopped (pw-cat exit 1)'])

  const b = await setup()
  b.backend.play(Buffer.alloc(FRAME * 4))
  b.backend.stop()
  b.rec.exit(null)
  assert.deepEqual(b.ended, [])
  assert.deepEqual(b.rec.killed, ['SIGTERM'])
  assert.deepEqual(b.out()[0].killed, ['SIGKILL'])
  b.backend.play(Buffer.alloc(FRAME * 4))
  assert.equal(b.out().length, 1, 'nothing respawns after stop')
  assert.equal(b.clock.active(), 0)
})

test('a separate output match picks the speaker; the mic keeps the main match', async () => {
  const { spawn, procs } = fakeSpawn()
  const resolve = async (kind: 'sources' | 'sinks', match: string) => (match ? `${kind}-${match}` : null)
  const backend = new PwCatBackend({ clock: new FakeClock(), spawn, resolve })
  const devices = await backend.start({ rate: RATE, device: 'USB Mic', outputDevice: 'hdmi' })
  assert.deepEqual(devices, { input: 'sources-USB Mic', output: 'sinks-hdmi' })
  backend.play(Buffer.alloc(FRAME * 4))
  assert.ok(procs.find((p) => p.direction === 'playback')!.args.join(' ').includes('--target sinks-hdmi'))
  backend.stop()
})

test('a mic already echo-cancelled by the system turns our AEC off; a cancelled speaker alone does not', async () => {
  const calls: string[] = []
  const aec = (): EchoCanceller => ({
    render: () => calls.push('render'),
    capture: (f) => (calls.push('capture'), f),
    close: () => calls.push('close')
  })
  const mic = await setup(aec(), { node: 'echo-cancel-source', direction: 'mic' })
  assert.deepEqual(mic.devices.systemEchoCancel, { node: 'echo-cancel-source', direction: 'mic' })
  assert.deepEqual(calls, ['close'], 'closed at once, not kept for later')
  mic.rec.data(Buffer.alloc(FRAME))
  mic.backend.play(Buffer.alloc(FRAME * 4))
  mic.clock.advance(200)
  assert.deepEqual(calls, ['close'], 'never fed')
  assert.equal(mic.mic.length, 1, 'the mic still flows, uncancelled by us')

  calls.length = 0
  const speaker = await setup(aec(), { node: 'echo-cancel-sink', direction: 'speaker' })
  assert.equal(speaker.devices.systemEchoCancel?.direction, 'speaker')
  speaker.rec.data(Buffer.alloc(FRAME))
  assert.deepEqual(calls, ['capture'])
})
