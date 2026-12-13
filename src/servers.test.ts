import { assert, test } from 'orca/testing'
import { activeServer, parseServerList, withServer } from './servers'

test('the server list takes bare URLs and name = URL lines, skipping junk and repeats', () => {
  const list = parseServerList(
    [
      '# lab',
      'Mac = wss://mac.example:8770/v1/realtime',
      'wss://gb10.example:8770/v1/realtime?x=1',
      '',
      'not a url',
      'Again = wss://mac.example:8770/v1/realtime'
    ].join('\n')
  )
  assert.deepEqual(list, [
    { name: 'Mac', url: 'wss://mac.example:8770/v1/realtime' },
    { name: 'gb10.example:8770', url: 'wss://gb10.example:8770/v1/realtime?x=1' }
  ])
})

test('adding a server appends a line once', () => {
  assert.equal(withServer('', 'wss://a/v1/realtime'), 'wss://a/v1/realtime')
  assert.equal(withServer('wss://a/v1/realtime\n', 'wss://b/v1/realtime', 'B'), 'wss://a/v1/realtime\nB = wss://b/v1/realtime')
  assert.equal(withServer('wss://a/v1/realtime', 'wss://a/v1/realtime'), 'wss://a/v1/realtime')
})

test('the server in use is the one picked while listed, else the first listed', () => {
  const list = parseServerList('A = wss://a/v1/realtime\nB = wss://b/v1/realtime')
  assert.equal(activeServer('wss://b/v1/realtime', list), 'wss://b/v1/realtime')
  assert.equal(activeServer('wss://gone/v1/realtime', list), 'wss://a/v1/realtime')
  assert.equal(activeServer('', list), 'wss://a/v1/realtime')
  assert.equal(activeServer('wss://old/v1/realtime', []), 'wss://old/v1/realtime', 'set before there was a list')
  assert.equal(activeServer('', []), '')
})
