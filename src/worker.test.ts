import { assert, test } from 'orca/testing'
import { shapeForSpeech } from './speech'
import { dropLeadingWords } from './worker'

test('drops code, tables, URLs and long paths; keeps the prose', () => {
  const md = [
    '## Done',
    'I fixed **the bug** in `src/app/main.py` — see [the PR](https://github.com/x/y/pull/1).',
    '```python',
    'print("hi")',
    '```',
    '| a | b |',
    '|---|---|',
    '- Run `pytest` again',
    'Logs are in /home/me/project/logs/run.txt'
  ].join('\n')
  assert.equal(
    shapeForSpeech(md),
    'Done. I fixed the bug in — see the PR. Run pytest again. Logs are in run.txt.'
  )
})

test('keeps short inline code and plain sentences', () => {
  assert.equal(shapeForSpeech('Set `voice` to breeze.'), 'Set voice to breeze.')
})

test('a continued turn sends only the words past what the chat already has', () => {
  // The re-transcription changed a word ("were at" -> "worked at"); counting words still lines up.
  assert.equal(
    dropLeadingWords('Yeah, it was your Samantha. Oh yeah, it worked at that time.', 5),
    'Oh yeah, it worked at that time.'
  )
  assert.equal(dropLeadingWords('Same words again.', 3), '')
})
