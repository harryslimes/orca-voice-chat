import { assert, test } from 'orca/testing'
import { armsNextTurn, commandKeyAction, detectNav, entersCommandMode, exitsCommandMode, navAnswer, navKeyAction, opensFollowUp, parseWakeWords, DEFAULT_WAKE_WORDS, NAV_FOLLOW_MS, NAV_LISTEN_MS } from './navgate'

const WORDS = parseWakeWords(DEFAULT_WAKE_WORDS)
const NAV_VERBS = ['go', 'open', 'show', 'switch', 'take', 'jump', 'focus', 'close', 'hide', 'toggle', 'back', 'forward', 'next', 'previous', 'find', 'bring', 'maximize', 'minimize', 'restore', 'select', 'pick', 'approve', 'allow', 'deny', 'answer', 'undo', 'cancel', 'revert']
const idle = (t: string) => detectNav(t, { wakeWords: WORDS, armed: false })
const armed = (t: string) => detectNav(t, { wakeWords: WORDS, armed: true })
const navUtterance = (t: string) => {
  const d = idle(t)
  assert.equal(d.nav, true, t)
  return d.nav === true ? d.utterance : ''
}

test('the default wake words parse to the alias list, the two-word alias included', () => {
  assert.deepEqual(WORDS, ['orca', 'orka', 'orcas', 'or ca', 'okra'])
  assert.deepEqual(parseWakeWords(' Orca ,, orca , Or  Ca. '), ['orca', 'or ca'])
  assert.deepEqual(parseWakeWords(''), [])
})

test('a wake word then a command is navigation, with the rest as the utterance', () => {
  assert.equal(navUtterance('Orca, go to snowstorm lite'), 'go to snowstorm lite')
  assert.equal(navUtterance('orca go to the ports panel'), 'go to the ports panel')
  assert.equal(navUtterance('Orka, switch to the governor chat'), 'switch to the governor chat')
  assert.equal(navUtterance('Orca: open voice settings'), 'open voice settings')
  assert.equal(navUtterance('Orca! show me the ports'), 'show me the ports')
  assert.equal(navUtterance('Orca? go back'), 'go back')
  assert.equal(navUtterance('Orcas, next tab'), 'next tab')
})

test('a greeting before the wake word is dropped', () => {
  assert.equal(navUtterance('Okay Orca, next tab'), 'next tab')
  assert.equal(navUtterance('Hey, orca, focus the terminal'), 'focus the terminal')
  assert.equal(navUtterance('ok orca show me the ports'), 'show me the ports')
})

test('the two-word and other aliases are wake words', () => {
  assert.equal(navUtterance('or ca, go to the chat'), 'go to the chat')
  assert.equal(navUtterance('Okra show me the ports'), 'show me the ports')
  assert.equal(navUtterance('OR CA: open settings'), 'open settings')
})

test('a bare wake word, or one followed only by punctuation, arms navigation', () => {
  assert.deepEqual(idle('Orca.'), { nav: 'arm' })
  assert.deepEqual(idle('Orca'), { nav: 'arm' })
  assert.deepEqual(idle('Orca,'), { nav: 'arm' })
  assert.deepEqual(idle('Okay Orca.'), { nav: 'arm' })
  assert.deepEqual(idle('ORCA?'), { nav: 'arm' })
})

test('wake words are case-insensitive, and the transcriber punctuation is ignored', () => {
  assert.equal(navUtterance('ORCA, GO TO THE README'), 'GO TO THE README')
  assert.equal(navUtterance('  orca,   go   to the ports  '), 'go   to the ports')
})

test('a wake word with a following word that is not a command is dictation', () => {
  for (const t of ['Orca has a bug in the plugin API', 'Orca plugin is broken', 'Orca 2 needs a fix', 'Orca is slow']) {
    const d = idle(t)
    assert.equal(d.nav, false, t)
  }
})

test("the possessive is never a wake word", () => {
  assert.equal(idle("Orca's plugin host needs a tabs method").nav, false)
  assert.equal(idle("orca’s plugin host needs a tabs method").nav, false)
  assert.equal(idle("Orca's, go to the README").nav, false)
})

test('a longer word that starts with a wake word is not one', () => {
  assert.equal(idle('orchestration is slow').nav, false)
  assert.equal(idle('orcastration go to the chat').nav, false)
  assert.equal(idle('or cabbage go to the chat').nav, false)
  assert.equal(idle('okrafarm go to the chat').nav, false)
})

test('the wake word in the middle of a turn is not one', () => {
  assert.deepEqual(idle('the orca plugin is broken'), { nav: false, reason: 'no wake word' })
  assert.equal(idle('go to the README and fix the typo').nav, false)
  assert.equal(idle('tell the agent to run the tests again').nav, false)
  assert.equal(idle('Please add a test for the parser').nav, false)
  assert.equal(idle('um tell orca to go and check').nav, false)
})

test('dictation phrases from the spec stay with the chat', () => {
  for (const t of [
    'Orca has a bug in the plugin API',
    "Orca's plugin host needs a tabs method",
    'the orca plugin is broken',
    'go to the README and fix the typo',
    'tell the agent to run the tests again',
    'orchestration is slow'
  ]) {
    assert.equal(idle(t).nav, false, t)
  }
})

test('empty and blank transcripts are not navigation', () => {
  assert.deepEqual(idle(''), { nav: false, reason: 'empty' })
  assert.deepEqual(idle('   '), { nav: false, reason: 'empty' })
  assert.deepEqual(armed(''), { nav: false, reason: 'empty' })
})

test('armed: any non-empty turn is navigation, reason armed', () => {
  assert.deepEqual(armed('show me the ports'), { nav: true, utterance: 'show me the ports', reason: 'armed' })
  assert.deepEqual(armed('the governor chat'), { nav: true, utterance: 'the governor chat', reason: 'armed' })
  assert.deepEqual(armed('Okay.'), { nav: true, utterance: 'Okay.', reason: 'armed' })
  assert.deepEqual(armed('Orca has a bug'), { nav: true, utterance: 'has a bug', reason: 'armed' })
})

test('armed: a leading wake word is taken off the utterance', () => {
  assert.deepEqual(armed('Orca, go to snowstorm lite'), { nav: true, utterance: 'go to snowstorm lite', reason: 'armed' })
  assert.deepEqual(armed('orca next tab'), { nav: true, utterance: 'next tab', reason: 'armed' })
})

test('armed: a wake word alone arms again', () => {
  assert.deepEqual(armed('Orca.'), { nav: 'arm' })
})

test('parseWakeWords drops blanks and duplicates, and lowercases', () => {
  assert.deepEqual(parseWakeWords('Orca, orca, ,OKRA'), ['orca', 'okra'])
  assert.deepEqual(parseWakeWords('orca, or  ca'), ['orca', 'or ca'])
})

test('navAnswer: a move says where it went, with the note when there is one', () => {
  assert.deepEqual(navAnswer({ result: 'action', label: 'snowstorm lite' }), { outcome: 'went', said: 'Now in snowstorm lite' })
  assert.deepEqual(navAnswer({ result: 'action', label: 'Ports', note: 'Pick the chat tab there.' }), {
    outcome: 'went',
    said: 'Now in Ports. Pick the chat tab there.'
  })
})

test('navAnswer: blocked, none and error', () => {
  assert.deepEqual(navAnswer({ result: 'action', label: 'Ports', blocked: 'It is on the other server.' }), {
    outcome: 'blocked',
    said: "Found Ports, but I can't go there: It is on the other server."
  })
  assert.deepEqual(navAnswer({ result: 'none' }), { outcome: 'none', said: "I couldn't find that." })
  assert.deepEqual(navAnswer({ result: 'error', error: 'boom' }), { outcome: 'error', said: 'Navigation failed.' })
})

// One test per case, so a failing phrase names itself.
const NAV_CASES: [string, string][] = [
  ['Orca, go to snowstorm lite', 'go to snowstorm lite'],
  ['orca go to the ports panel', 'go to the ports panel'],
  ['Orka, switch to the governor chat', 'switch to the governor chat'],
  ['Okay Orca, next tab', 'next tab'],
  ['Orca: open voice settings', 'open voice settings'],
  ['Orcas, previous workspace', 'previous workspace'],
  ['Or ca, take me to the README', 'take me to the README'],
  ['Okra, find the diff', 'find the diff']
]
for (const [said, utterance] of NAV_CASES) {
  test(`nav case: "${said}"`, () => {
    assert.deepEqual(idle(said), { nav: true, utterance, reason: 'wake-word' })
  })
}

const ARM_CASES = ['Orca.', 'Orca', 'Okay Orca.']
for (const said of ARM_CASES) {
  test(`arm case: "${said}"`, () => assert.deepEqual(idle(said), { nav: 'arm' }))
}

const DICTATION_CASES = [
  'Orca has a bug in the plugin API',
  "Orca's plugin host needs a tabs method",
  'the orca plugin is broken',
  'go to the README and fix the typo',
  'tell the agent to run the tests again',
  'orchestration is slow',
  'Orca is slow',
  'Please add a test for the parser'
]
for (const said of DICTATION_CASES) {
  test(`dictation case: "${said}"`, () => assert.equal(idle(said).nav, false))
}

for (const verb of NAV_VERBS) {
  test(`nav verb after the wake word: ${verb}`, () => assert.equal(idle(`Orca ${verb} it`).nav, true))
}

test('navAnswer: a confirm asks the question and keeps the pending action', () => {
  const pending = { id: 'p1', question: 'Run Rename tab?', expiresInMs: 8000 }
  assert.deepEqual(navAnswer({ result: 'action', outcome: 'confirm', said: 'Run Rename tab?', pending }), {
    outcome: 'confirm',
    said: 'Run Rename tab?',
    pending
  })
  assert.deepEqual(navAnswer({ result: 'action', outcome: 'confirm', pending }), {
    outcome: 'confirm',
    said: 'Run Rename tab?',
    pending
  })
})

test('navAnswer: a cancelled says Cancelled unless voice-nav gave other words', () => {
  assert.deepEqual(navAnswer({ result: 'none', outcome: 'cancelled' }), { outcome: 'cancelled', said: 'Cancelled' })
  assert.deepEqual(navAnswer({ result: 'none', outcome: 'cancelled', said: 'Too late' }), { outcome: 'cancelled', said: 'Too late' })
})

test('only a confirm arms the next turn for a yes', () => {
  assert.equal(armsNextTurn('confirm'), true)
  for (const o of ['went', 'none', 'blocked', 'error', 'cancelled'] as const) assert.equal(armsNextTurn(o), false, o)
})

test('after a confirm, a yes with no wake word is a command for voice-nav', () => {
  assert.deepEqual(armed('yes'), { nav: true, utterance: 'yes', reason: 'armed' })
  assert.deepEqual(armed('no, cancel'), { nav: true, utterance: 'no, cancel', reason: 'armed' })
})

for (const said of ['Orca, undo that', 'Orca, cancel', 'Orca, revert the change']) {
  test(`undo, cancel and revert are nav verbs: "${said}"`, () => {
    assert.equal(idle(said).nav, true, said)
  })
}

test('the nav key with voice mode off opens the mic for a navigation turn; on, it arms the turn', () => {
  assert.equal(navKeyAction({ voiceOn: false, navOnly: false }), 'listen')
  assert.equal(navKeyAction({ voiceOn: true, navOnly: false }), 'arm')
})

test('the nav key pressed again while the mic is open for a navigation turn closes it', () => {
  assert.equal(navKeyAction({ voiceOn: false, navOnly: true }), 'stop-listening')
  assert.equal(navKeyAction({ voiceOn: true, navOnly: true }), 'stop-listening')
})

test('the listen window is a real window', () => {
  assert.ok(NAV_LISTEN_MS > 0)
})

// With voice mode off, every turn the mic takes is a command: the wake word is optional.
test('navigation on its own: a turn with no wake word is a command for voice-nav', () => {
  const alone = (t: string) => detectNav(t, { wakeWords: WORDS, armed: true })
  assert.deepEqual(alone('show me the ports'), { nav: true, utterance: 'show me the ports', reason: 'armed' })
  assert.deepEqual(alone('Orca, go to snowstorm lite'), { nav: true, utterance: 'go to snowstorm lite', reason: 'armed' })
  assert.deepEqual(alone('Orca.'), { nav: 'arm' })
  assert.equal(alone('   ').nav, false)
})

// The wake word said at the end of a command: the owner's "Open the voice chat workspace, Orca."
test('a wake word at the end after a comma makes a navigation turn', () => {
  assert.deepEqual(idle('Open the voice chat workspace, Orca.'), {
    nav: true,
    utterance: 'Open the voice chat workspace',
    reason: 'wake-word'
  })
  assert.equal(navUtterance('Go to snowstorm lite, orca'), 'Go to snowstorm lite')
  assert.equal(navUtterance('show the ports, Orka!'), 'show the ports')
})

test('a wake word at the end after a full stop makes a navigation turn', () => {
  assert.equal(navUtterance('show the ports. Orca!'), 'show the ports')
  assert.equal(navUtterance('switch to the governor chat. Orcas?'), 'switch to the governor chat')
})

test('a trailing wake word with no command word is dictation', () => {
  assert.equal(idle('tell the orca.').nav, false)
  assert.equal(idle('I think the orca plugin is broken.').nav, false)
  assert.equal(idle('Open the ports Orca').nav, false)
  assert.equal(idle("Open the ports, Orca's.").nav, false)
})

test('a leading wake word is still dictation when the command word is not first', () => {
  assert.equal(idle('Orca has a bug in the plugin API').nav, false)
  assert.equal(idle('Orca has a bug, Orca.').nav, false)
})

test('armed: a trailing wake word is taken off the utterance', () => {
  assert.deepEqual(armed('Open the voice chat workspace, Orca.'), {
    nav: true,
    utterance: 'Open the voice chat workspace',
    reason: 'armed'
  })
})

// Follow-ups (NAV_FOLLOW_MS after a spoken answer): the owner's "Open appearance." after "Open Settings."
test('a follow-up command needs no wake word; dictation in the window still goes to the chat', () => {
  const follow = (t: string) => detectNav(t, { wakeWords: WORDS, armed: false, followUp: true })
  assert.deepEqual(follow('Open appearance.'), { nav: true, utterance: 'Open appearance', reason: 'follow-up' })
  assert.deepEqual(follow('And now show the ports'), { nav: true, utterance: 'show the ports', reason: 'follow-up' })
  assert.deepEqual(follow('Orca, go back'), { nav: true, utterance: 'go back', reason: 'wake-word' })
  assert.equal(follow('I think the build is broken.').nav, false)
  assert.equal(follow('Thanks.').nav, false)
  // Outside the window the same words are dictation.
  assert.equal(idle('Open appearance.').nav, false)
})

test('every answer but a confirm or a failure opens the follow-up window', () => {
  for (const o of ['went', 'none', 'blocked', 'cancelled'] as const) assert.equal(opensFollowUp(o), true, o)
  assert.equal(opensFollowUp('confirm'), false)
  assert.equal(opensFollowUp('error'), false)
  assert.equal(NAV_FOLLOW_MS, 6000)
})

// Sticky command mode: "Orca, stop", "stop navigation", "exit command mode" leave it.
test('command mode is left by "Orca, stop", "stop navigation" or "exit command mode"', () => {
  for (const t of ['Orca, stop.', 'Okay Orca, stop', 'Stop navigation.', 'exit command mode', 'Orca, exit command mode!', 'Command mode off.', 'Please stop navigating.'])
    assert.equal(exitsCommandMode(t, WORDS), true, t)
  for (const t of ['Stop.', 'stop the server', 'Open the terminal', 'Orca, stop the agent', 'go to command mode settings'])
    assert.equal(exitsCommandMode(t, WORDS), false, t)
})

test('the command-mode key enters command mode, or leaves it; with voice off it opens the microphone', () => {
  assert.equal(commandKeyAction({ session: false, commandMode: false }), 'start')
  assert.equal(commandKeyAction({ session: true, commandMode: false }), 'enter')
  assert.equal(commandKeyAction({ session: true, commandMode: true }), 'exit')
})

// "Orca, start" enters command mode, as the command-mode key does; a bare "start" is dictation.
test('"Orca, start", "Orca, command mode", "start navigation" enter command mode; "start" alone does not', () => {
  for (const t of ['Orca, start.', 'Orca start', 'Okay Orca, start', 'Orca, command mode.', 'Start navigation.', 'Orca, start command mode!', 'start command mode'])
    assert.equal(entersCommandMode(t, WORDS), true, t)
  for (const t of ['Start.', 'start', 'command mode', 'Orca, start the server', 'start the tests', 'Orca, stop'])
    assert.equal(entersCommandMode(t, WORDS), false, t)
})
