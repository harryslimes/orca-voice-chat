import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const requests = {
  'voices.list': () => ({ voices: [{ id: 'omnivoice|clone:a', backend: 'omnivoice', description: 'A' }], current: 'omnivoice|clone:a' }),
  'voice.state': () => ({ on: true, chat: 'Test chat' })
}

// The pickers only show once a server is set; without one the panel shows the setup card instead.
const CONFIGURED = { serverUrl: 'wss://voice.example:8770/v1/realtime' }

test('a heard transcript shows in the Heard box', async () => {
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: CONFIGURED }) })
  await p.post('voice.hearing', { speaking: true })
  await p.post('voice.heard', { itemId: 'i1', text: 'hello there', final: true, at: Date.now() })
  await p.settled()
  assert.deepEqual(p.errors, [])
  assert.ok(JSON.stringify(p.tree()).includes('hello there'), JSON.stringify(p.tree()).slice(0, 2000))
  p.unmount()
})

test('a live line the server drops goes back to the last real turn', async () => {
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: CONFIGURED }) })
  await p.post('voice.heard', { itemId: 'a', text: 'first turn', final: true, at: 1 })
  await p.post('voice.heard', { itemId: 'live-2', text: 'echo of the reply', final: false, at: 2 })
  await p.post('voice.heard.dropped', { itemId: 'live-2' })
  await p.settled()
  const tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('first turn') && !tree.includes('echo of the reply'), tree.slice(0, 1500))
  p.unmount()
})

test('the panel says whether echo cancellation is running', async () => {
  const withAec = { ...requests, 'voice.state': () => ({ on: true, chat: 'Test chat', aec: true }) }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: withAec as never, settings: CONFIGURED }) })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('echo cancelling on'))
  await p.post('voice.state', { on: true, chat: 'Test chat', aec: false })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('echo cancelling off'))
  p.unmount()
})

test('the pin switch shows the target, flips the setting, and a stuck target says why', async () => {
  const stuck = {
    ...requests,
    'voice.state': () => ({ on: true, chat: 'Test chat', mode: 'follow', notice: 'No chat in docs, still on Test chat' })
  }
  const host = mockHost({ capabilities: ['settings:own'], requests: stuck as never, settings: { ...CONFIGURED, targetMode: 'follow' } })
  const p = await mount(panel, { host })
  await p.settled()
  const tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('No chat in docs, still on Test chat'), tree.slice(0, 2000))
  assert.ok(tree.includes('Pin to Test chat'), tree.slice(0, 2000))
  await p.toggle({ label: 'Pin to Test chat (now follows focus)' })
  assert.equal(host.data().settings.targetMode, 'pinned')
  assert.ok(JSON.stringify(p.tree()).includes('Pinned to Test chat'))
  p.unmount()
})

test('the speech-to-text picker offers the default, marks unavailable models, and shows the one in use', async () => {
  const stt = {
    ...requests,
    'stt.list': () => ({
      models: [
        { id: 'cohere-2', description: 'Cohere Transcribe 2 (2B)', available: true },
        { id: 'down', description: 'Down model', available: false }
      ],
      default: 'cohere-2',
      current: ''
    }),
    'voice.state': () => ({ on: true, chat: 'Test chat', stt: 'cohere-2', sttNotice: 'Speech-to-text model "down" failed; the server default is in use' })
  }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: stt as never, settings: CONFIGURED }) })
  await p.settled()
  assert.deepEqual(p.errors, [])
  const tree = JSON.stringify(p.tree())
  for (const want of ['Cohere Transcribe 2 (2B) (server default)', 'Down model (unavailable)', 'In use: cohere-2', 'the server default is in use'])
    assert.ok(tree.includes(want), `${want} in ${tree.slice(0, 2500)}`)
  p.unmount()
})

test('with no servers listed the panel says to add one in the plugin settings', async () => {
  const host = mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: { serverUrl: '', servers: '' } })
  const p = await mount(panel, { host })
  await p.settled()
  assert.deepEqual(p.errors, [])
  const tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('Add at least one voice server in the plugin settings (Voice servers)'), tree.slice(0, 2000))
  assert.ok(!tree.includes('Speech-to-text model') && !tree.includes('Voice model') && !tree.includes('wss://'), tree.slice(0, 2000))
  p.unmount()
})

test('a server set before there was a list still works, shown by its host, never as a URL', async () => {
  const host = mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: CONFIGURED })
  const p = await mount(panel, { host })
  await p.settled()
  const tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('Voice model') && !tree.includes('Add at least one voice server'), tree.slice(0, 2000))
  assert.equal(p.find({ type: 'Collapsible', label: 'Server' })?.props.description, undefined, 'hidden until Settings opens')
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  assert.equal(p.find({ type: 'Collapsible', label: 'Server' })?.props.description, 'voice.example:8770')
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  p.unmount()
})

test('settings sit in closed Voice and Audio sections with summaries; pin, start and Heard stay outside', async () => {
  const host = mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: { ...CONFIGURED, patience: 'patient' } })
  const p = await mount(panel, { host })
  await p.settled()
  const pickers = () => p.findAll({ label: /^(Patience|Voice model|Voice|Speech-to-text model|Push to talk.*)$/ }).filter((e) => e.type !== 'Collapsible')
  assert.equal(pickers().length, 0, 'closed by default')
  assert.equal(p.find({ type: 'Collapsible', label: 'Settings' })?.props.description, undefined, 'no preview line')
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  const voice = p.find({ type: 'Collapsible', label: 'Voice' })
  assert.equal(String(voice?.props.description ?? ''), 'A · Patient')
  assert.ok(p.find({ type: 'Collapsible', label: 'Audio' }))
  assert.ok(p.find({ type: 'Collapsible', label: 'Server' }))
  assert.ok(p.find({ type: 'Switch', label: /^Pin/ }), 'the pin is always in view')
  assert.ok(p.find({ type: 'Button', text: 'Stop' }))
  assert.ok(p.find({ text: 'Heard' }))
  await p.toggle({ type: 'Collapsible', label: 'Voice' })
  assert.ok(pickers().length >= 4, 'opening it shows the pickers')
  await p.select({ label: 'Patience' }, 'snappy')
  assert.equal(host.data().settings.patience, 'snappy')
  await p.toggle({ label: /^Acknowledge/ })
  assert.equal(host.data().settings.acknowledge, false)
  await p.toggle({ type: 'Collapsible', label: 'Voice' }) // the sections are shared by later mounts
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  p.unmount()
})

test('a Replay button shows once there is a reply to replay, and asks the worker to play it', async () => {
  let replays = 0
  const withReplay = {
    ...requests,
    'voice.state': () => ({ on: true, chat: 'Test chat', canReplay: false }),
    'voice.replay': () => (replays++, { message: 'Replaying the last reply' })
  }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: withReplay as never, settings: CONFIGURED }) })
  await p.settled()
  assert.equal(p.find({ type: 'Button', text: 'Replay last reply' }), null, 'nothing to replay yet')
  await p.post('voice.state', { on: true, chat: 'Test chat', canReplay: true })
  await p.settled()
  await p.press({ type: 'Button', text: 'Replay last reply' })
  assert.equal(replays, 1)
  await p.post('voice.state', { on: true, chat: 'Test chat', canReplay: true, replaying: true })
  await p.settled()
  assert.ok(p.find({ type: 'Button', text: 'Stop replay' }))
  p.unmount()
})

test('mic and speaker pickers list the devices, keep a typed name, and save the exact device', async () => {
  const withDevices = {
    ...requests,
    'voice.state': () => ({ on: true, chat: 'Test chat', mic: 'Arctis 7+ Mono', speaker: 'Arctis 7+ Digital Stereo' }),
    'devices.list': () => ({
      inputs: [{ name: 'alsa_input.usb-Arctis.mono', description: 'Arctis 7+ Mono' }],
      outputs: [
        { name: 'alsa_output.hdmi', description: 'HDMI (TV)' },
        { name: 'alsa_output.usb-Arctis.iec958', description: 'Arctis 7+ Digital Stereo' }
      ]
    })
  }
  const host = mockHost({ capabilities: ['settings:own'], requests: withDevices as never, settings: { ...CONFIGURED, deviceMatch: 'Arctis', outputMatch: '' } })
  const p = await mount(panel, { host })
  await p.settled()
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  assert.ok(String(p.find({ type: 'Collapsible', label: 'Audio' })?.props.description).startsWith('Arctis 7+ Mono → Arctis 7+ Digital Stereo'))
  await p.toggle({ type: 'Collapsible', label: 'Audio' })
  const tree = JSON.stringify(p.tree())
  assert.ok(!tree.includes('Name containing'), 'a name that matches a device shows as that device')
  assert.equal(p.find({ label: 'Microphone' })?.props.value, 'alsa_input.usb-Arctis.mono')
  await p.select({ label: 'Speaker' }, 'alsa_output.hdmi')
  assert.equal(host.data().settings.outputMatch, 'alsa_output.hdmi')
  await p.select({ label: 'Speaker' }, '__none__')
  assert.equal(host.data().settings.outputMatch, '')
  await p.toggle({ label: /^Echo cancellation/ })
  assert.equal(host.data().settings.echoCancellation, false)
  await p.toggle({ type: 'Collapsible', label: 'Audio' })
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  p.unmount()
})

test('stopping shows no message; a failed start says why; the header is only there while on', async () => {
  let starts = 0
  const toggling = {
    ...requests,
    'voice.toggle': () => (starts++ % 2 === 0 ? { on: false, message: 'Voice off' } : { on: false, message: 'Voice failed: no mic' })
  }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: toggling as never, settings: CONFIGURED }) })
  await p.settled()
  assert.ok(p.find({ text: /^Talking to/ }))
  await p.press({ type: 'Button', text: 'Stop' })
  let tree = JSON.stringify(p.tree())
  assert.ok(!tree.includes('Voice off') && !tree.includes('Talking to'), tree.slice(0, 1500))
  await p.press({ type: 'Button', text: 'Start in this workspace' })
  tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('Voice failed: no mic'), tree.slice(0, 1500))
  p.unmount()
})

test('the Server section is a picker over the listed servers, with no URL field', async () => {
  let tests = 0
  const withTest = { ...requests, 'server.test': () => (tests++, { ok: true, message: 'Connected, 3 voices' }) }
  const host = mockHost({
    capabilities: ['settings:own'],
    requests: withTest as never,
    settings: { serverUrl: '', servers: 'Mac = wss://mac.example/v1/realtime\nGB10 = wss://gb10.example/v1/realtime' }
  })
  const p = await mount(panel, { host })
  await p.settled()
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  await p.toggle({ type: 'Collapsible', label: 'Server' })
  const picker = p.find({ label: 'Server', type: 'Select' })
  assert.equal(picker?.props.value, 'wss://mac.example/v1/realtime', 'nothing picked yet: the first listed')
  assert.equal(p.find({ type: 'Input' }), null)
  assert.ok(!JSON.stringify(p.tree()).includes('Add to list'))
  await p.select({ label: 'Server', type: 'Select' }, 'wss://gb10.example/v1/realtime')
  assert.equal(host.data().settings.serverUrl, 'wss://gb10.example/v1/realtime')
  assert.equal(tests, 1, 'switching tests the new server')
  await p.toggle({ type: 'Collapsible', label: 'Server' })
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  p.unmount()
})

test('the server default model is listed once, marked as the default', async () => {
  const stt = {
    ...requests,
    'stt.list': () => ({
      models: [
        { id: 'cohere-2', description: 'Cohere Transcribe 2 (2B)', available: true },
        { id: 'cohere-2-4bit', description: 'Cohere Transcribe 2 (2B, 4-bit)', available: true }
      ],
      default: 'cohere-2',
      current: ''
    })
  }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: stt as never, settings: CONFIGURED }) })
  await p.settled()
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  await p.toggle({ type: 'Collapsible', label: 'Voice' })
  const options = (p.find({ label: 'Speech-to-text model' })?.props.options ?? []) as { value: string; label: string }[]
  assert.deepEqual(options.map((o) => o.label), ['Cohere Transcribe 2 (2B) (server default)', 'Cohere Transcribe 2 (2B, 4-bit)'])
  await p.toggle({ type: 'Collapsible', label: 'Voice' })
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  p.unmount()
})

test('what was heard clears once voice targets another chat', async () => {
  const host = mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: CONFIGURED })
  const p = await mount(panel, { host })
  await p.post('voice.state', { on: true, chat: 'Chat A', chatId: 'a' })
  await p.post('voice.heard', { itemId: 'i1', text: 'fix the tests', final: true, at: 1 })
  await p.post('voice.heard.sent', { itemId: 'i1', chatId: 'a', chat: 'Chat A' })
  await p.settled()
  let tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('fix the tests') && !tree.includes('Sent to'), tree.slice(0, 2500))
  await p.post('voice.state', { on: true, chat: 'Chat A (renamed)', chatId: 'a' })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('fix the tests'), 'a rename is not a switch')
  // A turn still being sent stays even if the target moves meanwhile.
  await p.post('voice.heard', { itemId: 'i2', text: 'and the docs', final: true, at: 2 })
  await p.post('voice.state', { on: true, chat: 'Chat B', chatId: 'b' })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('and the docs'))
  await p.post('voice.heard.sent', { itemId: 'i2', chatId: 'a', chat: 'Chat A' })
  await p.post('voice.state', { on: true, chat: 'Chat C', chatId: 'c' })
  await p.settled()
  tree = JSON.stringify(p.tree())
  assert.ok(!tree.includes('and the docs') && tree.includes('What you say shows here'), tree.slice(0, 2500))
  p.unmount()
})

test('the header names the workspace as well as the chat, since the two can be named quite differently', async () => {
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: requests as never, settings: CONFIGURED }) })
  await p.post('voice.state', { on: true, chat: 'Voice mode auto-starts a chat', chatId: 'a', workspace: 'Fix voice chat plugin' })
  await p.settled()
  assert.ok(p.find({ text: 'Talking to a chat in Fix voice chat plugin' }))
  assert.ok(p.find({ text: 'Voice mode auto-starts a chat' }))
  p.unmount()
})

const SPEAKER_OFFERED = {
  available: true,
  minEnrolSeconds: 20,
  enrolSeconds: 30,
  testSeconds: 3,
  profileId: 'p-1',
  saved: true,
  filterOn: false,
  recording: null
}

async function openVoice(p: Awaited<ReturnType<typeof mount>>): Promise<void> {
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
  await p.toggle({ type: 'Collapsible', label: 'Voice' })
}
// The sections are shared by later mounts: close them again.
async function closeVoice(p: Awaited<ReturnType<typeof mount>>): Promise<void> {
  await p.toggle({ type: 'Collapsible', label: 'Voice' })
  await p.toggle({ type: 'Collapsible', label: 'Settings' })
}

test('without speaker verification on the server, the switch is greyed out and says why, with Check again', async () => {
  let refreshed = 0
  const none = {
    ...requests,
    'speaker.state': (input: { refresh?: boolean }) => {
      if (input?.refresh) refreshed++
      return { ...SPEAKER_OFFERED, available: false, profileId: '', saved: false }
    }
  }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: none as never, settings: CONFIGURED }) })
  await p.settled()
  await openVoice(p)
  const sw = p.find({ type: 'Switch', label: 'Only respond to my voice' })
  assert.ok(sw, 'the switch is in the Voice settings')
  assert.equal(sw?.props.disabled, true)
  assert.ok(JSON.stringify(p.tree()).includes("doesn't offer speaker verification"))
  assert.equal(p.find({ type: 'Button', text: 'Record my voice' }), null)
  const before = refreshed
  await p.press({ type: 'Button', text: 'Check again' })
  await p.settled()
  assert.equal(refreshed, before + 1, 'Check again asks the server afresh')
  await closeVoice(p)
  p.unmount()
})

test('with a profile saved, Voice settings offer the filter switch, and a test shows a green light on a match', async () => {
  const offered = { ...requests, 'speaker.state': () => SPEAKER_OFFERED }
  const host = mockHost({ capabilities: ['settings:own'], requests: offered as never, settings: CONFIGURED })
  const p = await mount(panel, { host })
  await p.settled()
  await openVoice(p)
  const sw = p.find({ type: 'Switch', label: 'Only respond to my voice' })
  assert.ok(sw, 'the filter switch')
  assert.notEqual(sw?.props.disabled, true)
  assert.ok(p.find({ type: 'Button', text: 'Record again' }))
  await p.toggle({ type: 'Switch', label: 'Only respond to my voice' })
  assert.equal(host.data().settings.speakerFilter, true)
  await p.post('speaker.result', { purpose: 'test', ok: true, match: true, score: 0.83, threshold: 0.7 })
  await p.settled()
  const tree = JSON.stringify(p.tree())
  assert.ok(tree.includes('Match') && tree.includes('score 0.83'), tree.slice(0, 1500))
  await p.post('speaker.result', { purpose: 'test', ok: true, match: false, score: 0.2, threshold: null })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('No match'))
  await closeVoice(p)
  p.unmount()
})

test('a segment the server rejects says "Ignored someone else" for a moment', async () => {
  const offered = { ...requests, 'speaker.state': () => SPEAKER_OFFERED }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: offered as never, settings: CONFIGURED }) })
  await p.settled()
  await openVoice(p)
  assert.ok(!JSON.stringify(p.tree()).includes('Ignored someone else'))
  await p.post('speaker.rejected', { score: 0.1 })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('Ignored someone else'))
  await closeVoice(p)
  p.unmount()
})

test('an enrolment that is too short says so, and nothing is saved for it', async () => {
  const none = {
    ...requests,
    'speaker.state': () => ({ ...SPEAKER_OFFERED, profileId: '', saved: false })
  }
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: none as never, settings: CONFIGURED }) })
  await p.settled()
  await openVoice(p)
  assert.equal(p.find({ type: 'Switch', label: 'Only respond to my voice' })?.props.disabled, true, 'nothing to match yet')
  assert.ok(JSON.stringify(p.tree()).includes('read these aloud'), 'the sentences to read')
  await p.post('speaker.result', { purpose: 'enrol', ok: true, quality: 'too_short', message: 'Need 20 s.', seconds: 4 })
  await p.settled()
  assert.ok(JSON.stringify(p.tree()).includes('Too short'))
  await closeVoice(p)
  p.unmount()
})
