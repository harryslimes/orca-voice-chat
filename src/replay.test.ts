import { assert, test } from 'orca/testing'
import { ReplyRecorder } from './replay'

const pcm = (n: number, v = 1) => Buffer.alloc(n, v)

test('the last reply is kept whole once its response ends, and replaces the one before', () => {
  const r = new ReplyRecorder()
  assert.equal(r.latest(), null)
  r.add(pcm(4, 1))
  r.add(pcm(2, 2))
  assert.equal(r.latest(), null, 'not until the response is done')
  r.done()
  assert.deepEqual([...(r.latest() ?? [])], [1, 1, 1, 1, 2, 2])
  r.add(pcm(2, 3))
  r.done()
  assert.deepEqual([...(r.latest() ?? [])], [3, 3])
})

test('a response with no audio, or a discarded one, leaves the previous reply', () => {
  const r = new ReplyRecorder()
  r.add(pcm(2, 7))
  r.done()
  r.done()
  r.add(pcm(2, 9))
  r.discard()
  r.done()
  assert.deepEqual([...(r.latest() ?? [])], [7, 7])
})

test('a very long reply keeps only its start', () => {
  const r = new ReplyRecorder(5)
  r.add(pcm(3, 1))
  r.add(pcm(3, 2))
  r.add(pcm(3, 3))
  r.done()
  assert.deepEqual([...(r.latest() ?? [])], [1, 1, 1, 2, 2])
})
