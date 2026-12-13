import { assert, test } from 'orca/testing'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AecDump, dumpWanted } from './aecdump'

test('the dump writes three aligned 16 kHz WAVs with headers fixed on close', () => {
  const root = mkdtempSync(join(tmpdir(), 'aecdump-'))
  const d = new AecDump(root, new Date(0))
  d.write(new Float32Array([0.5, -0.5]), new Float32Array([0.25, 0]), new Float32Array([0, 0]))
  d.write(new Float32Array([1]), new Float32Array([0]), new Float32Array([0]))
  d.close()
  const mic = readFileSync(join(d.dir, 'mic.wav'))
  assert.equal(mic.length, 44 + 6)
  assert.equal(mic.readUInt32LE(40), 6)
  assert.equal(mic.readUInt32LE(24), 16000)
  assert.equal(mic.readInt16LE(44), 16384)
  assert.equal(mic.readInt16LE(48), 32767, 'clipped, not wrapped')
  assert.equal(readFileSync(join(d.dir, 'ref.wav')).readInt16LE(44), 8192)
  assert.equal(d.write(new Float32Array([0]), new Float32Array([0]), new Float32Array([0])), false)
})

test('the dump is wanted only while its flag file exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'aecflag-'))
  const flag = join(root, 'aec-dump')
  assert.equal(dumpWanted(flag), false)
  writeFileSync(flag, '')
  assert.equal(dumpWanted(flag), true)
})
