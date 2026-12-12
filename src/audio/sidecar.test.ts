import { assert, test } from 'orca/testing'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { ClockMap, FrameDecoder, encodeFrame, ensureExecutable, sidecarName, sidecarPath, type SidecarMessage } from './sidecar'
import { FakeSidecar } from './fakes'

function decodeAll(chunks: Buffer[]): { msgs: SidecarMessage[]; bad: string[] } {
  const msgs: SidecarMessage[] = []
  const bad: string[] = []
  const d = new FrameDecoder((m) => msgs.push(m), (b) => bad.push(b))
  for (const c of chunks) d.push(c)
  return { msgs, bad }
}

// Whatever FakeSidecar emits on stdout, captured as bytes.
function wire(fn: (s: FakeSidecar) => void): Buffer {
  const s = new FakeSidecar('x', [])
  const out: Buffer[] = []
  s.stdout.on('data', (b: Buffer) => out.push(b))
  fn(s)
  return Buffer.concat(out)
}

test('protocol: every sidecar message parses, even fed a byte at a time', () => {
  const bytes = wire((s) => {
    s.hello({ input: { name: 'Arctis 7+ Mono', matched: true } })
    s.mic(1_000_000, 1_020_500, Buffer.from([1, 0, 255, 255]))
    s.consumed(5, 2_000_000, 48_000, 480)
    s.dropped(6, 1234)
    s.error('output', 'device gone', false)
    s.emit('L', Buffer.from('mic running'))
  })
  const { msgs, bad } = decodeAll([...bytes].map((b) => Buffer.from([b])))
  assert.deepEqual(bad, [])
  assert.deepEqual(
    msgs.map((m) => m.type),
    ['hello', 'mic', 'consumed', 'dropped', 'error', 'log']
  )
  const [hello, mic, consumed, dropped, error, log] = msgs
  assert.equal(hello.type === 'hello' && hello.hello.input?.name, 'Arctis 7+ Mono')
  assert.ok(mic.type === 'mic' && mic.capturedUs === 1_000_000 && mic.nowUs === 1_020_500)
  assert.deepEqual(mic.type === 'mic' && [...mic.pcm], [1, 0, 255, 255])
  assert.deepEqual(consumed, { type: 'consumed', nowUs: 5, dueUs: 2_000_000, first: 48_000, count: 480 })
  assert.deepEqual(dropped, { type: 'dropped', nowUs: 6, count: 1234 })
  assert.deepEqual(error, { type: 'error', scope: 'output', message: 'device gone', fatal: false })
  assert.deepEqual(log, { type: 'log', line: 'mic running' })
})

test('protocol: the layout is the one sidecar/src/proto.rs writes', () => {
  // consumed(1, 2, 3, 4) from the Rust side's own test: 'C', len 28, then i64 i64 u64 u32.
  const rust = Buffer.from('431c000000' + '0100000000000000' + '0200000000000000' + '0300000000000000' + '04000000', 'hex')
  const { msgs } = decodeAll([rust])
  assert.deepEqual(msgs, [{ type: 'consumed', nowUs: 1, dueUs: 2, first: 3, count: 4 }])
  assert.equal(encodeFrame('F').toString('hex'), '4600000000')
  assert.equal(encodeFrame('P', Buffer.from([1, 0])).toString('hex'), '50020000000100')
})

test('protocol: a corrupt length stops decoding instead of allocating it; short payloads are skipped', () => {
  const huge = Buffer.from([0x4d, 0xff, 0xff, 0xff, 0x7f])
  const { msgs, bad } = decodeAll([huge, encodeFrame('L', Buffer.from('after'))])
  assert.equal(bad.length, 1)
  // Whatever follows a corrupt header is out of step; what arrives in later chunks parses again.
  assert.deepEqual(msgs, [{ type: 'log', line: 'after' }])
  const short = decodeAll([encodeFrame('C', Buffer.alloc(4)), encodeFrame('X', Buffer.alloc(2))])
  assert.deepEqual(short.msgs, [])
})

test('clock map: the quickest arrival sets the offset, later slow ones do not move it', () => {
  const c = new ClockMap()
  c.observe(1_000_000, 5_003) // 3 ms of pipe latency
  c.observe(1_020_000, 5_021) // 1 ms: better
  c.observe(1_040_000, 5_090) // a stall: ignored
  assert.equal(c.toLocal(1_100_000), 5_101)
})

test('binary path: per platform and arch beside src/, .exe on Windows, overridable', () => {
  const url = 'file:///plugins/voice-chat/src/audio/sidecar.ts'
  assert.equal(sidecarPath('linux', 'x64', {}, url), '/plugins/voice-chat/bin/linux-x64/orca-voice-audio')
  assert.equal(sidecarPath('darwin', 'arm64', {}, url), '/plugins/voice-chat/bin/darwin-arm64/orca-voice-audio')
  assert.ok(sidecarPath('win32', 'x64', {}, url).endsWith('win32-x64/orca-voice-audio.exe'))
  assert.equal(sidecarName('win32'), 'orca-voice-audio.exe')
  assert.equal(sidecarPath('linux', 'x64', { ORCA_VOICE_AUDIO_SIDECAR: '/tmp/dev-build' }, url), '/tmp/dev-build')
  assert.throws(() => sidecarPath('linux', 'x64', {}, 'orca-plugin://voice-chat/src/audio/sidecar.ts'))
})

test('executable bit: restored when lost, a clear message when it cannot be', async () => {
  const chmods: [string, number][] = []
  const fs = (mode: number, chmodFails = false) => ({
    stat: async () => ({ mode, isFile: () => true }),
    chmod: async (p: string, m: number) => {
      if (chmodFails) throw new Error('EPERM')
      chmods.push([p, m])
    }
  })
  await ensureExecutable('/p/bin', 'linux', fs(0o100755))
  assert.deepEqual(chmods, [], 'already executable: left alone')
  await ensureExecutable('/p/bin', 'darwin', fs(0o100644))
  assert.deepEqual(chmods, [['/p/bin', 0o100755]])
  await ensureExecutable('/p/bin.exe', 'win32', fs(0o100644))
  assert.equal(chmods.length, 1, 'Windows has no executable bit')
  await assert.rejects(ensureExecutable('/p/bin', 'linux', fs(0o100644, true)), /chmod \+x '\/p\/bin'/)
  const missing = { stat: async () => Promise.reject(new Error('ENOENT')), chmod: async () => undefined }
  await assert.rejects(ensureExecutable('/p/bin', 'linux', missing), /no audio helper for this system/)
})

// The committed binary for the machine running the tests, if there is one, really runs and
// speaks protocol 1 (built by scripts/build-sidecar.sh). No devices are opened.
test('the vendored binary for this platform runs', async () => {
  const path = sidecarPath()
  if (!existsSync(path)) return
  await ensureExecutable(path)
  const out = await new Promise<string>((resolve, reject) =>
    execFile(path, ['--version'], { timeout: 10000 }, (err, stdout) => (err ? reject(err) : resolve(stdout)))
  )
  assert.match(out, /^orca-voice-audio \S+ protocol 1$/m)
})
