import { assert, test } from 'orca/testing'
import { shapeForSpeech } from './speech'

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
