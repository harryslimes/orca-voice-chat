import { assert, test } from 'orca/testing'
import { confirmation, effortFor, matchModel, parseCommand, spoken, spokenLabel, type CatalogModel } from './commands'

const W = 'Orca'
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'].map((value) => ({ value }))
const CLAUDE: CatalogModel[] = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5', isDefault: true, efforts: LEVELS },
  { id: 'claude-fable-5-2', label: 'Fable 5.2', efforts: LEVELS },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: LEVELS },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: LEVELS },
  { id: 'claude-sonnet-5', label: 'Sonnet 5', efforts: LEVELS },
  { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', efforts: LEVELS },
  { id: 'opus', label: 'Opus', efforts: LEVELS },
  { id: 'sonnet', label: 'Sonnet', efforts: LEVELS },
  { id: 'haiku', label: 'Haiku', efforts: LEVELS }
]
const PI_LEVELS = ['off', 'low', 'high', 'xhigh'].map((value) => ({ value }))
const PI: CatalogModel[] = [
  { id: 'ijah/Qwen3.8-Flash-Next-native', label: 'Ijah · Qwen3.8 Flash-Next', efforts: PI_LEVELS },
  { id: 'ijah/Swift-1.5-Flash-Next-native', label: 'Ijah · Swift-1.5 Flash-Next', efforts: PI_LEVELS },
  { id: 'splish/SiliconSpecies/Swift-1.5-Qwen3.8-27B-Splash', label: 'Splish · Swift 1.5 Splash', efforts: PI_LEVELS },
  { id: 'omlx/Qwen4-35B-A3B-oQ8e-mtp', label: 'oMLX · Qwen4 35B-A3B oQ8e (8-bit)', efforts: PI_LEVELS },
  { id: 'splash-oq8e/local/qwen4-35b-a3b-oq8e', label: 'Splash · Qwen4 35B-A3B oQ8e', isDefault: true, efforts: PI_LEVELS },
  { id: 'splash-oq6e/local/qwen4-35b-a3b-oq6e', label: 'Splash · Qwen4 35B-A3B oQ6e', efforts: PI_LEVELS }
]
const one = (phrase: string, models: CatalogModel[]) => {
  const m = matchModel(phrase, models)
  return m.kind === 'one' ? m.model.id : m.kind === 'several' ? m.models.map((x) => x.id).sort() : null
}

test('a turn is a command only when it starts with the command word', () => {
  assert.equal(parseCommand('Compact the notes for me', W), null)
  assert.equal(parseCommand('Tell Orca to compact', W), null)
  assert.equal(parseCommand('I said orca earlier', W), null)
  assert.deepEqual(parseCommand('Orca, compact.', W), { kind: 'slash', name: 'compact', args: '' })
  assert.deepEqual(parseCommand('Hey Orca, compact', W), { kind: 'slash', name: 'compact', args: '' })
  assert.deepEqual(parseCommand('Orka compact', W), { kind: 'slash', name: 'compact', args: '' })
  assert.equal(parseCommand('Orca, compact', ''), null, 'an empty command word turns commands off')
})

test('chat commands are said without "slash", with arguments where they take them', () => {
  assert.deepEqual(parseCommand('Orca, compact and keep the API notes.', W), { kind: 'slash', name: 'compact', args: 'keep the api notes' })
  assert.deepEqual(parseCommand('Orca, clear', W), { kind: 'slash', name: 'clear', args: '' })
  assert.deepEqual(parseCommand('Orca, cost.', W), { kind: 'slash', name: 'cost', args: '' })
  assert.deepEqual(parseCommand('Orca, security review', W), { kind: 'slash', name: 'security-review', args: '' })
  assert.deepEqual(parseCommand('Orca, run delegate the tests', W), { kind: 'slash', name: 'delegate', args: 'the tests' })
  assert.deepEqual(parseCommand('Orca, slash context', W), { kind: 'slash', name: 'context', args: '' })
})

test('new chats, with or without a model and effort', () => {
  assert.deepEqual(parseCommand('Orca, new chat.', W), { kind: 'new' })
  assert.deepEqual(parseCommand('Orca, start a new session', W), { kind: 'new' })
  assert.deepEqual(parseCommand('Orca, new chat with Sonnet on high.', W), { kind: 'new', model: 'sonnet', effort: 'high' })
  assert.deepEqual(parseCommand('Orca, new Opus chat', W), { kind: 'new', model: 'opus' })
  assert.deepEqual(parseCommand('Orca, new chat, extra high effort', W), { kind: 'new', effort: 'xhigh' })
  assert.deepEqual(parseCommand('Orca, open a new chat using Qwen four eight bit', W), { kind: 'new', model: 'qwen 4 8 bit' })
})

test('switching model, and effort alone', () => {
  assert.deepEqual(parseCommand('Orca, switch to Haiku.', W), { kind: 'model', model: 'haiku' })
  assert.deepEqual(parseCommand('Orca, change the model to Opus on max', W), { kind: 'model', model: 'opus', effort: 'max' })
  assert.deepEqual(parseCommand('Orca, use Qwen 3.8', W), { kind: 'model', model: 'qwen 3.8' })
  assert.deepEqual(parseCommand('Orca, effort high', W), { kind: 'effort', effort: 'high' })
  assert.deepEqual(parseCommand('Orca, set reasoning to max.', W), { kind: 'effort', effort: 'max' })
  assert.deepEqual(parseCommand('Orca, low effort', W), { kind: 'effort', effort: 'low' })
  assert.deepEqual(parseCommand('Orca, thinking off', W), { kind: 'effort', effort: 'off' })
})

test('help and things it does not know', () => {
  assert.deepEqual(parseCommand('Orca.', W), { kind: 'help' })
  assert.deepEqual(parseCommand('Orca, what can you do?', W), { kind: 'help' })
  assert.deepEqual(parseCommand('Orca, make me a sandwich', W), { kind: 'unknown', rest: 'make me a sandwich' })
})

test('number words become digits, and version points join', () => {
  assert.equal(spoken('Sonnet five point five'), 'sonnet 5.5')
  assert.equal(spoken('Qwen three point eight, please.'), 'qwen 3.8 please')
  assert.equal(spoken('Qwen 3.8.'), 'qwen 3.8')
})

test('Claude models: a plain name picks the plain alias, a version picks that version', () => {
  assert.equal(one('sonnet', CLAUDE), 'sonnet')
  assert.equal(one('Haiku', CLAUDE), 'haiku')
  assert.equal(one('sonnet 5.5', CLAUDE), 'claude-sonnet-5-5')
  assert.equal(one('sonnet five point five', CLAUDE), 'claude-sonnet-5-5')
  assert.equal(one('sonnet 4.6', CLAUDE), 'claude-sonnet-4-6')
  assert.equal(one('fable', CLAUDE), 'claude-fable-5-2')
  assert.equal(one('gpt', CLAUDE), null)
})

test('local models are found by runner, family and quant, and two runners of one model ask which', () => {
  assert.deepEqual(one('qwen 4 8 bit', PI), ['omlx/Qwen4-35B-A3B-oQ8e-mtp', 'splash-oq8e/local/qwen4-35b-a3b-oq8e'])
  assert.equal(one('splash qwen 4 8', PI), 'splash-oq8e/local/qwen4-35b-a3b-oq8e')
  assert.equal(one('splash 6', PI), 'splash-oq6e/local/qwen4-35b-a3b-oq6e')
  assert.equal(one('ijah qwen', PI), 'ijah/Qwen3.8-Flash-Next-native')
  // Splish's Swift is a Qwen3.8 fine-tune, so "Qwen 3.8" alone is a fair question.
  assert.deepEqual(one('qwen 3.8', PI), ['ijah/Qwen3.8-Flash-Next-native', 'splish/SiliconSpecies/Swift-1.5-Qwen3.8-27B-Splash'])
  assert.equal(one('ijah swift', PI), 'ijah/Swift-1.5-Flash-Next-native')
  assert.deepEqual(one('swift', PI), ['ijah/Swift-1.5-Flash-Next-native', 'splish/SiliconSpecies/Swift-1.5-Qwen3.8-27B-Splash'])
  assert.equal(spokenLabel(PI[3]), 'Qwen4 35B-A3B oQ8e')
})

test('effort levels come from the model; max means its highest', () => {
  assert.deepEqual(effortFor('high', CLAUDE[0]), { value: 'high' })
  assert.deepEqual(effortFor('max', PI[0]), { value: 'xhigh' })
  assert.deepEqual(effortFor('minimal', PI[0]), { value: 'low' })
  assert.deepEqual(effortFor('medium', PI[0]), { error: 'Ijah Qwen3.8 Flash-Next takes thinking off, low, high or extra high' })
  assert.deepEqual(effortFor('high', null), { value: 'high' })
})

test('yes and no, with or without the command word', () => {
  for (const y of ['Yes.', 'Yeah, do it', 'Orca, yes', 'Go ahead please']) assert.equal(confirmation(y, W), true, y)
  for (const n of ['No.', 'Cancel', 'Orca, never mind', "Don't"]) assert.equal(confirmation(n, W), false, n)
  assert.equal(confirmation('What does clear do?', W), null)
})
