import { assert, test } from 'orca/testing'
import { ActiveTabReader, activeChatFrom, chatSessionOfTab } from './activetab'

const ID = '518d3be9-ada3-448d-97d3-6bedba48e973'
const WT = 'a57f6703-0662-40b2-a8d7-398024be02df::/home/jc/nudibranch'

test('a chat tab id gives its session; other tabs give nothing', () => {
  assert.equal(chatSessionOfTab(`structured-agent-session-${ID}`), ID)
  assert.equal(chatSessionOfTab(`agent-session:${ID}`), ID)
  assert.equal(chatSessionOfTab('web-terminal-0068b98c-2c51-4b97-a515-0f624d27eeec'), null)
  assert.equal(chatSessionOfTab(null), null)
})

test("the workspace's active chat is found under any host entry, and a terminal tab is not a chat", () => {
  const rows = [
    { part_key: JSON.stringify(['runtime:x', 'activeTabIdByWorktree', 'other::/p']), payload: JSON.stringify(`structured-agent-session-${'1'.repeat(8)}-1111-1111-1111-${'1'.repeat(12)}`) },
    { part_key: JSON.stringify(['runtime:y', 'activeTabIdByWorktree', WT]), payload: 'null' },
    { part_key: JSON.stringify(['activeTabIdByWorktree', WT]), payload: JSON.stringify(`structured-agent-session-${ID}`) },
    { part_key: 'not json', payload: 'x' }
  ]
  assert.equal(activeChatFrom(rows, WT), ID)
  assert.equal(activeChatFrom([{ part_key: JSON.stringify(['activeTabIdByWorktree', WT]), payload: '"web-terminal-1"' }], WT), null)
  assert.equal(activeChatFrom(rows, 'missing::/x'), null)
})

test('the reader answers from the database, and after a failure gives up quietly', () => {
  let opened = 0
  let fail = false
  const logs: string[] = []
  const reader = new ActiveTabReader('/profile.db', (m) => logs.push(m), () => {
    opened++
    return {
      prepare: () => ({
        all: () => {
          if (fail) throw new Error('database is locked')
          return [{ part_key: JSON.stringify(['activeTabIdByWorktree', WT]), payload: JSON.stringify(`structured-agent-session-${ID}`) }]
        }
      }),
      close: () => undefined
    }
  })
  assert.equal(reader.chatIn(WT), ID)
  assert.equal(reader.chatIn(WT), ID)
  assert.equal(opened, 1, 'opened once')
  fail = true
  assert.equal(reader.chatIn(WT), null)
  assert.equal(reader.chatIn(WT), null)
  assert.equal(logs.length, 1)
  assert.equal(new ActiveTabReader(null).chatIn(WT), null, 'no profile: no answer')
})
