import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'

const requests = {
  'voices.list': () => ({ voices: [{ id: 'omnivoice|clone:a', backend: 'omnivoice', description: 'A' }], current: 'omnivoice|clone:a' }),
  'voice.state': () => ({ on: true, chat: 'Test chat' })
}

test('a heard transcript shows in the Heard box', async () => {
  const p = await mount(panel, { host: mockHost({ capabilities: ['settings:own'], requests: requests as never }) })
  await p.post('voice.hearing', { speaking: true })
  await p.post('voice.heard', { itemId: 'i1', text: 'hello there', final: true, at: Date.now() })
  await p.settled()
  assert.deepEqual(p.errors, [])
  assert.ok(JSON.stringify(p.tree()).includes('hello there'), JSON.stringify(p.tree()).slice(0, 2000))
  p.unmount()
})
