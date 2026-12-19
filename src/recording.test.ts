import { assert, test } from 'orca/testing'
import {
  RecordGate,
  Recorder,
  TurnSpans,
  commandForWorkspace,
  remoteAliases,
  repoIdOf,
  workspaceKeys,
  cueTone,
  mergedStopCut,
  parseRecordCommands,
  recordingFilename,
  spokenSeconds,
  startsWithPhrase,
  stopPhraseIn,
  uploadRecording,
  type Fetch,
  type RecordCommand
} from './recording'

const RATE = 24000
const ms = (n: number) => Math.round((n * RATE) / 1000)

function reaper(extra = ''): RecordCommand {
  return parseRecordCommands(`Game Music Studio = reaper | http://127.0.0.1:8765/upload${extra}`).commands[0]
}

// ---------------------------------------------------------------- settings

test('a line parses to a command with the default phrases', () => {
  const { commands, errors } = parseRecordCommands('Game Music Studio = Reaper | http://127.0.0.1:8765/upload')
  assert.deepEqual(errors, [])
  assert.deepEqual(commands, [
    { project: 'Game Music Studio', wakeWord: 'reaper', startPhrase: 'reaper record', stopPhrase: 'reaper stop', url: 'http://127.0.0.1:8765/upload', label: 'Reaper' }
  ])
})

test('stop= overrides the stop phrase, in any position after the wake word', () => {
  const a = parseRecordCommands('p = reaper | stop=Reaper, done. | https://x.example/up').commands[0]
  assert.equal(a.stopPhrase, 'reaper done')
  assert.equal(a.url, 'https://x.example/up')
  const b = parseRecordCommands('p = studio one | https://x.example/up | stop = cut').commands[0]
  assert.equal(b.startPhrase, 'studio one record')
  assert.equal(b.stopPhrase, 'cut')
  assert.equal(b.label, 'Studio One')
})

test('blank lines and comments are skipped; bad lines are reported and left out', () => {
  const { commands, errors } = parseRecordCommands(
    [
      '# my commands',
      '',
      'Good = reaper | http://h/up',
      'no equals sign',
      'P =  | http://h/up',
      'P = word',
      'P = word | ftp://h/up',
      'P = word | http://h/up | extra',
      'P = word | http://h/up | stop=word record'
    ].join('\n')
  )
  assert.deepEqual(
    commands.map((c) => c.project),
    ['Good']
  )
  assert.equal(errors.length, 6)
  assert.match(errors[0], /^line 4: /)
  assert.match(errors[1], /no wake word/)
  assert.match(errors[2], /no URL/)
  assert.match(errors[3], /isn't an http/)
  assert.match(errors[4], /didn't understand "extra"/)
  assert.match(errors[5], /can't be the start phrase/)
  assert.deepEqual(parseRecordCommands(''), { commands: [], errors: [] })
})

test('a project matches by name ignoring case and - _ spaces, or by id; the first line wins', () => {
  const { commands } = parseRecordCommands('game music studio = reaper | http://h/a\nproj-123 = ardour | http://h/b\nGame Music Studio = other | http://h/c')
  assert.equal(commandForWorkspace(commands, { id: 'w1', project: 'Game_Music-Studio', projectId: 'zzz' })?.wakeWord, 'reaper')
  assert.equal(commandForWorkspace(commands, { id: 'w2', project: 'Something else', projectId: 'proj-123' })?.wakeWord, 'ardour')
  assert.equal(commandForWorkspace(commands, { id: 'w3', project: 'Elsewhere', projectId: 'p-9' }), null)
  assert.equal(commandForWorkspace(commands, { id: 'w4', project: null, projectId: null }), null)
  assert.equal(commandForWorkspace(commands, null), null)
})

// A worktree on the paired Windows server: not in the desktop's workspace.list, so no project name or id.
const REMOTE = '31261098-caff-4498-a6dc-f0e322c9995b::C:/Users/jrlco/Projects/game-music-studio'

test("a paired server's workspace matches by its repo id, its full id or its folder name", () => {
  const line = (key: string) => parseRecordCommands(`${key} = reaper | http://h/up`).commands
  for (const key of ['31261098-caff-4498-a6dc-f0e322c9995b', REMOTE, 'game-music-studio', 'Game Music Studio', 'GAME_MUSIC_STUDIO'])
    assert.equal(commandForWorkspace(line(key), { id: REMOTE })?.wakeWord, 'reaper', key)
  // With the desktop's "runtime:<server>|" prefix, and a Windows path with backslashes.
  assert.equal(commandForWorkspace(line('game music studio'), { id: `runtime:env-1|${REMOTE}` })?.wakeWord, 'reaper')
  assert.equal(commandForWorkspace(line('pygames'), { id: 'beb24efb::C:\\Users\\jrlco\\Projects\\pygames' })?.wakeWord, 'reaper')
  assert.equal(commandForWorkspace(line('other-studio'), { id: REMOTE }), null)
})

test("a folder workspace not in workspace.list matches by its own id (a bot's home)", () => {
  const { commands } = parseRecordCommands('folder:2ea5e2ba-bf89-48f8-80d3-46bd56e23266 = reaper | http://h/up')
  assert.equal(commandForWorkspace(commands, { id: 'runtime:env-bot|folder:2ea5e2ba-bf89-48f8-80d3-46bd56e23266' })?.wakeWord, 'reaper')
})

test("the paired server's repo and project lists name the workspace", () => {
  assert.equal(repoIdOf(REMOTE), '31261098-caff-4498-a6dc-f0e322c9995b')
  assert.equal(repoIdOf('runtime:x|abc::/p'), 'abc')
  assert.equal(repoIdOf('folder:2ea5'), null)
  const aliases = remoteAliases(
    '31261098-caff-4498-a6dc-f0e322c9995b',
    [{ id: '31261098-caff-4498-a6dc-f0e322c9995b', displayName: 'game-music-studio', path: 'C:/Users/jrlco/Projects/game-music-studio' }, { id: 'other', displayName: 'pygames' }],
    [{ id: 'repo:31261098-caff-4498-a6dc-f0e322c9995b', displayName: 'Music Lab', sourceRepoIds: ['31261098-caff-4498-a6dc-f0e322c9995b'] }]
  )
  assert.deepEqual(aliases, ['game-music-studio', 'game-music-studio', 'Music Lab', 'repo:31261098-caff-4498-a6dc-f0e322c9995b'])
  const { commands } = parseRecordCommands('music lab = reaper | http://h/up')
  assert.equal(commandForWorkspace(commands, { id: REMOTE, aliases })?.wakeWord, 'reaper')
  assert.deepEqual(workspaceKeys({ id: REMOTE, aliases }), ['31261098 caff 4498 a6dc f0e322c9995b::c:/users/jrlco/projects/game music studio', '31261098 caff 4498 a6dc f0e322c9995b', 'game music studio', 'music lab', 'repo:31261098 caff 4498 a6dc f0e322c9995b'])
})

// ---------------------------------------------------------------- phrases

test('the start phrase starts the turn, punctuation and a greeting aside', () => {
  for (const t of ['Reaper record.', 'reaper, record', 'Okay, Reaper record!', 'Reaper record the next take']) assert.ok(startsWithPhrase(t, 'reaper record'), t)
  for (const t of ['the reaper record', 'reaper recorder', 'reaper', 'record']) assert.ok(!startsWithPhrase(t, 'reaper record'), t)
})

test('the stop phrase is matched as a suffix: the whole turn, or the end of one merged with humming', () => {
  assert.equal(stopPhraseIn('Reaper, stop.', 'reaper stop'), 'clean')
  assert.equal(stopPhraseIn('Mm hmm mm mm. Reaper stop.', 'reaper stop'), 'merged')
  assert.equal(stopPhraseIn('Reaper stop the music', 'reaper stop'), 'none')
  assert.equal(stopPhraseIn('grim reaperstop', 'reaper stop'), 'none')
  assert.equal(stopPhraseIn('', 'reaper stop'), 'none')
})

// ---------------------------------------------------------------- turn spans

test('a turn span is the union of its speech, and an open span is left for the next turn', () => {
  const s = new TurnSpans()
  s.started(100)
  s.stopped(200)
  s.started(250) // a pause waited out: same turn
  s.stopped(400)
  s.started(500) // the next turn began before this one's transcript
  assert.deepEqual(s.take(undefined, 600), { start: 100, end: 400 })
  s.stopped(700)
  assert.deepEqual(s.take(undefined, 800), { start: 500, end: 700 })
  assert.equal(s.take(undefined, 900), null)
})

test('spans are matched by item id when the server names items', () => {
  const s = new TurnSpans()
  s.started(100, 'a')
  s.stopped(200, 'a')
  s.started(300, 'b')
  s.stopped(400, 'b')
  assert.deepEqual(s.take('b', 500), { start: 300, end: 400 })
  assert.deepEqual(s.take('a', 500), { start: 100, end: 200 })
})

test('a span whose stop never came ends now', () => {
  const s = new TurnSpans()
  s.started(100)
  assert.deepEqual(s.take(undefined, 450), { start: 100, end: 450 })
})

// ---------------------------------------------------------------- recorder

// A frame whose samples are their own local index (mod 32768), so slices can be checked.
function frame(start: number, n: number): Buffer {
  const b = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) b.writeInt16LE((start + i) % 32768, i * 2)
  return b
}
const first = (b: Buffer) => b.readInt16LE(0)

test('server time maps to the local sample count, and a reconnect starts the server clock again', () => {
  const r = new Recorder(RATE)
  const n = ms(20)
  for (let i = 0; i < 50; i++) r.add(frame(i * n, n), true) // 1 s sent
  assert.equal(r.atServerMs(500), ms(500))
  // The socket is down for 0.5 s: frames are kept but have no server time.
  for (let i = 50; i < 75; i++) r.add(frame(i * n, n), false)
  r.reconnected()
  for (let i = 75; i < 125; i++) r.add(frame(i * n, n), true)
  // 200 ms on the new connection is 1.5 s + 200 ms of local audio.
  assert.equal(r.atServerMs(200), ms(1700))
  // Past what was sent: now.
  assert.equal(r.atServerMs(60_000), r.now())
})

test('the recorder keeps a pre-roll when idle and everything from the hold point while recording', () => {
  const r = new Recorder(RATE, 1000, 5000)
  const n = ms(20)
  for (let i = 0; i < 150; i++) r.add(frame(i * n, n), true) // 3 s
  // Idle: only the last second is kept.
  assert.equal(r.slice(0, ms(1000)).length, 0)
  assert.equal(r.slice(ms(2000), ms(3000)).length, ms(1000) * 2)
  r.hold(ms(2500))
  for (let i = 150; i < 300; i++) r.add(frame(i * n, n), true) // 3 s more
  const kept = r.slice(ms(2500), ms(6000))
  assert.equal(kept.length, ms(3500) * 2)
  assert.equal(first(kept), ms(2500) % 32768)
  r.release()
  assert.equal(r.slice(0, ms(4000)).length, 0)
})

// ---------------------------------------------------------------- the gate

function gate(cutAt = 0) {
  const cuts: { start: number; end: number }[] = []
  const g = new RecordGate({ cut: (span) => (cuts.push(span), cutAt) })
  return { g, cuts }
}

test('start, drop everything while recording, then stop at the clean stop turn', () => {
  const { g } = gate()
  const cmd = reaper()
  assert.deepEqual(g.onTurn('Fix the build please', { start: 0, end: 10 }, cmd, 20), { kind: 'pass' })
  assert.deepEqual(g.onTurn('Reaper, record.', { start: 100, end: 1000 }, cmd, 1500), { kind: 'start', cmd, from: 1000 })
  assert.ok(g.recording())
  // Humming turned into words, a hallucination, the start phrase again, a navigation command: all dropped.
  for (const t of ['Mm mm mm.', 'Thank you for watching.', 'Reaper record', 'Orca, open the ports']) assert.deepEqual(g.onTurn(t, { start: 2000, end: 3000 }, cmd, 3500), { kind: 'drop', why: 'recording' })
  // Even with no command for where voice is now (focus moved): the recording keeps its own.
  assert.equal(g.onTurn('la la', null, null, 4000).kind, 'drop')
  assert.deepEqual(g.onTurn('Reaper stop.', { start: 50_000, end: 51_000 }, null, 52_000), { kind: 'stop', cmd, from: 1000, to: 50_000, why: 'phrase', merged: false })
  assert.equal(g.recording(), null)
})

test('a stop phrase merged with humming is cut inside its turn', () => {
  const { g, cuts } = gate(30_000)
  const cmd = reaper()
  g.onTurn('reaper record', { start: 0, end: 1000 }, cmd, 2000)
  const a = g.onTurn('Hmm hmm hmm reaper stop', { start: 10_000, end: 50_000 }, cmd, 60_000)
  assert.deepEqual(a, { kind: 'stop', cmd, from: 1000, to: 40_000, why: 'phrase', merged: true })
  assert.deepEqual(cuts, [{ start: 10_000, end: 50_000 }])
})

test('the same words do nothing special where no command applies', () => {
  const { g } = gate()
  assert.deepEqual(g.onTurn('Reaper record', { start: 0, end: 10 }, null, 20), { kind: 'pass' })
  assert.deepEqual(g.onTurn('Reaper stop', { start: 0, end: 10 }, null, 20), { kind: 'pass' })
  assert.equal(g.recording(), null)
})

test('a stop phrase with nothing recording is dropped, not sent to the chat', () => {
  const { g } = gate()
  assert.deepEqual(g.onTurn('Reaper stop.', { start: 0, end: 10 }, reaper(), 20), { kind: 'drop', why: 'not recording' })
})

test('a custom stop phrase replaces the default one', () => {
  const { g } = gate()
  const cmd = reaper(" | stop=that's a take")
  g.onTurn('reaper record', { start: 0, end: 100 }, cmd, 200)
  assert.equal(g.onTurn('reaper stop', { start: 300, end: 400 }, cmd, 500).kind, 'drop')
  assert.equal(g.onTurn("That's a take!", { start: 600, end: 700 }, cmd, 800).kind, 'stop')
})

test('with no timestamps the recording runs from and to the moment of the transcript', () => {
  const { g } = gate()
  const cmd = reaper()
  assert.deepEqual(g.onTurn('reaper record', null, cmd, 500), { kind: 'start', cmd, from: 500 })
  assert.deepEqual(g.onTurn('reaper stop', null, cmd, 9000), { kind: 'stop', cmd, from: 500, to: 9000, why: 'phrase', merged: false })
})

test('the maximum length and voice going off end a recording; never before its start', () => {
  const { g } = gate()
  const cmd = reaper()
  assert.deepEqual(g.end(100, 'max'), { kind: 'pass' })
  g.onTurn('reaper record', { start: 0, end: 1000 }, cmd, 1200)
  assert.deepEqual(g.end(5000, 'max'), { kind: 'stop', cmd, from: 1000, to: 5000, why: 'max', merged: false })
  g.onTurn('reaper record', { start: 0, end: 1000 }, cmd, 1200)
  assert.deepEqual(g.end(500, 'voice off'), { kind: 'stop', cmd, from: 1000, to: 1000, why: 'voice off', merged: false })
})

// ---------------------------------------------------------------- trimming a merged stop phrase

// Tone at a level for `msLen`, or silence (level 0).
function audio(parts: [number, number][]): Buffer {
  const chunks = parts.map(([msLen, level]) => {
    const n = ms(msLen)
    const b = Buffer.alloc(n * 2)
    for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / RATE) * level * 32767), i * 2)
    return b
  })
  return Buffer.concat(chunks)
}

test('a short pause before the phrase is where it is cut', () => {
  // 3 s of humming, a 150 ms breath, "reaper stop" (800 ms), then 300 ms of quiet the server counted in the turn.
  const pcm = audio([
    [3000, 0.3],
    [150, 0],
    [800, 0.5],
    [300, 0]
  ])
  const cut = mergedStopCut(pcm, RATE, 2)
  assert.ok(Math.abs(cut - ms(3000)) <= ms(20), `cut at ${cut / 24} ms`)
})

test('a pause between the words of the phrase is not taken for the cut', () => {
  // humming, a breath, "reaper" 400 ms, a 120 ms pause, "stop" 350 ms.
  const pcm = audio([
    [3000, 0.3],
    [150, 0],
    [400, 0.5],
    [120, 0],
    [350, 0.5]
  ])
  const cut = mergedStopCut(pcm, RATE, 2)
  assert.ok(Math.abs(cut - ms(3000)) <= ms(20), `cut at ${cut / 24} ms`)
})

test('with no pause at all a fixed length per word is cut before the end of speech', () => {
  const pcm = audio([
    [4000, 0.3],
    [200, 0]
  ])
  assert.equal(mergedStopCut(pcm, RATE, 2), ms(4000 - 900))
  assert.equal(mergedStopCut(Buffer.alloc(0), RATE, 2), 0)
})

// ---------------------------------------------------------------- upload

test('the upload is multipart with the WAV as file, and the project and wake word', async () => {
  const calls: { url: string; body: FormData }[] = []
  const ok: Fetch = async (url, init) => (calls.push({ url, body: init.body }), { ok: true, status: 200 })
  const cmd = reaper()
  const wavBytes = new Uint8Array([82, 73, 70, 70])
  const at = new Date('2026-12-19T01:37:39.123Z')
  const r = await uploadRecording(cmd, wavBytes, 42.4, at, ok)
  assert.deepEqual(r, { ok: true, message: 'Sent 42 seconds to Reaper.' })
  assert.equal(calls[0].url, 'http://127.0.0.1:8765/upload')
  const file = calls[0].body.get('file') as File
  assert.equal(file.name, 'reaper-2026-12-19T01-37-39Z.wav')
  assert.equal(file.type, 'audio/wav')
  assert.equal(file.size, 4)
  assert.equal(calls[0].body.get('project'), 'Game Music Studio')
  assert.equal(calls[0].body.get('wake_word'), 'reaper')
  assert.equal(calls[0].body.get('duration_seconds'), '42.40')
})

test('upload failures are reported plainly', async () => {
  const cmd = reaper()
  const at = new Date()
  const bad: Fetch = async () => ({ ok: false, status: 500, statusText: 'Internal Server Error' })
  assert.deepEqual(await uploadRecording(cmd, new Uint8Array(1), 5, at, bad), { ok: false, message: "Couldn't send the recording to Reaper: it answered 500 Internal Server Error." })
  const down: Fetch = async () => {
    throw new Error('fetch failed')
  }
  assert.deepEqual(await uploadRecording(cmd, new Uint8Array(1), 5, at, down), { ok: false, message: "Couldn't send the recording to Reaper: fetch failed." })
})

test('small helpers: seconds said, filenames, cues', () => {
  assert.equal(spokenSeconds(0.4), '1 second')
  assert.equal(spokenSeconds(1.4), '1 second')
  assert.equal(spokenSeconds(119.6), '120 seconds')
  assert.equal(recordingFilename(parseRecordCommands('p = studio one | http://h/u').commands[0], new Date('2026-01-02T03:04:05Z')), 'studio-one-2026-01-02T03-04-05Z.wav')
  const cue = cueTone('start', RATE)
  assert.equal(cue.length, ms(180) * 2)
  assert.notDeepEqual(cue, cueTone('stop', RATE))
})

// ---------------------------------------------------------------- end to end, with the fake pw-cat

// The mic through the real PwCat backend (fake process), into the recorder, with the server's turns at given
// times on its clock: the recording is exactly the audio between the phrases.
test('a recording through the audio backend is cut at the server timestamps, across a reconnect', async () => {
  const { PwCatBackend } = await import('./audio/pwcat')
  const { FakeClock, fakeSpawn } = await import('./audio/fakes')
  const { spawn, procs } = fakeSpawn()
  const backend = new PwCatBackend({ clock: new FakeClock(), spawn, resolve: async () => null, detectEchoCancel: async () => null })
  const recorder = new Recorder(RATE)
  const spans = new TurnSpans()
  const g = new RecordGate({ cut: (span, cmd) => mergedStopCut(recorder.slice(span.start, span.end), RATE, cmd.stopPhrase.split(' ').length) })
  let connected = true
  backend.on('mic', (f) => recorder.add(f, connected))
  await backend.start({ rate: RATE, device: '' })
  const mic = procs.find((p) => p.direction === 'record')!
  // Each sample's value is its index (mod 32768), in uneven chunks as pw-cat writes them.
  let fed = 0
  const play = (msLen: number) => {
    const until = fed + ms(msLen)
    while (fed < until) {
      const n = Math.min(until - fed, 701)
      mic.data(frame(fed, n))
      fed += n
    }
  }
  const cmd = reaper()
  play(1500) // "reaper record" at 200–1000 ms on the server clock, then the transcript arrives
  spans.started(recorder.atServerMs(200))
  spans.stopped(recorder.atServerMs(1000))
  const start = g.onTurn('Reaper record.', spans.take(undefined, recorder.now()), cmd, recorder.now())
  assert.equal(start.kind, 'start')
  recorder.hold(start.kind === 'start' ? start.from : 0)
  play(2000) // whistling
  connected = false // the server restarts: 500 ms not sent
  play(500)
  connected = true
  recorder.reconnected()
  play(3000) // more whistling, then "reaper stop" at 3000–3800 ms on the new connection's clock
  play(1500)
  spans.started(recorder.atServerMs(3000))
  spans.stopped(recorder.atServerMs(3800))
  const stop = g.onTurn('Reaper stop', spans.take(undefined, recorder.now()), cmd, recorder.now())
  assert.equal(stop.kind, 'stop')
  if (stop.kind !== 'stop') return
  // From 1.0 s (local) to 1.5 + 2.0 + 0.5 + 3.0 = 7.0 s local.
  assert.equal(stop.from, ms(1000))
  assert.equal(stop.to, ms(7000))
  const pcm = recorder.slice(stop.from, stop.to)
  assert.equal(pcm.length, ms(6000) * 2)
  assert.equal(first(pcm), ms(1000) % 32768)
  assert.equal(pcm.readInt16LE(pcm.length - 2), (ms(7000) - 1) % 32768)
  backend.stop()
})
