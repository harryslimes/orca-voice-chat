#!/usr/bin/env node
// Reads an AEC dump (mic.wav, ref.wav, clean.wav from ~/.cache/orca-voice-chat/aec-dumps/<time>/,
// see src/aecdump.ts) and reports, for each stretch where something was playing:
//   delay  where the echo really sits against the reference AEC3 was given (cross-correlation)
//   corr   how strongly the mic matches the reference at that delay (0..1; low = little echo)
//   erle   how much quieter the cleaned mic is than the raw mic over that stretch (dB)
// Usage: node scripts/aec-analyze.mjs <dump dir> [--max-lag-ms 1500]
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
if (!dir) {
  console.error('usage: aec-analyze.mjs <dump dir> [--max-lag-ms N]')
  process.exit(1)
}
const lagArg = process.argv.indexOf('--max-lag-ms')
const MAX_LAG_MS = lagArg > 0 ? Number(process.argv[lagArg + 1]) : 1500
const RATE = 16000
const DEC = 4 // correlate at 4 kHz: plenty for a delay to a few ms
const R = RATE / DEC

function wav(name) {
  const b = readFileSync(join(dir, name))
  const n = (b.length - 44) >> 1
  const x = new Float32Array(n)
  for (let i = 0; i < n; i++) x[i] = b.readInt16LE(44 + i * 2) / 32768
  return x
}

const mic = wav('mic.wav')
const ref = wav('ref.wav')
const clean = wav('clean.wav')
const N = Math.min(mic.length, ref.length, clean.length)

// Playback stretches: 50 ms blocks with reference energy, merged across gaps under 300 ms.
const BLOCK = RATE / 20
const active = []
for (let b = 0; b * BLOCK < N; b++) {
  let e = 0
  for (let i = b * BLOCK; i < Math.min(N, (b + 1) * BLOCK); i++) e += ref[i] * ref[i]
  active.push(e / BLOCK > 1e-6)
}
const stretches = []
let start = -1
let lastOn = -10
for (let b = 0; b < active.length; b++) {
  if (active[b]) {
    if (start < 0 || b - lastOn > 6) {
      if (start >= 0) stretches.push([start, lastOn + 1])
      start = b
    }
    lastOn = b
  }
}
if (start >= 0) stretches.push([start, lastOn + 1])

function decimate(x, from, to) {
  const out = new Float32Array(Math.floor((to - from) / DEC))
  for (let i = 0; i < out.length; i++) {
    let s = 0
    for (let k = 0; k < DEC; k++) s += x[from + i * DEC + k]
    out[i] = s / DEC
  }
  return out
}

const energy = (x, a, b) => {
  let e = 0
  for (let i = a; i < b; i++) e += x[i] * x[i]
  return e
}
const db = (v) => (10 * Math.log10(v)).toFixed(1)

console.log(`${dir}: ${(N / RATE).toFixed(1)} s, ${stretches.length} playback stretches (max lag ${MAX_LAG_MS} ms)`)
console.log('  at(s)   len(s)  delay(ms)  corr   mic(dBFS) ref(dBFS) erle(dB)')
for (const [b0, b1] of stretches) {
  const a = b0 * BLOCK
  const b = Math.min(N, b1 * BLOCK)
  if (b - a < RATE / 2) continue
  const maxLag = Math.round((MAX_LAG_MS * R) / 1000)
  const r = decimate(ref, a, b)
  const m = decimate(mic, a, Math.min(N, b + maxLag * DEC))
  const er = r.reduce((s, v) => s + v * v, 0)
  let best = 0
  let bestLag = 0
  for (let lag = 0; lag <= maxLag && lag + r.length <= m.length; lag++) {
    let s = 0
    let em = 0
    for (let i = 0; i < r.length; i++) {
      s += r[i] * m[i + lag]
      em += m[i + lag] * m[i + lag]
    }
    const c = em > 0 && er > 0 ? s / Math.sqrt(er * em) : 0
    if (Math.abs(c) > Math.abs(best)) {
      best = c
      bestLag = lag
    }
  }
  const n = b - a
  const erle = energy(mic, a, b) / Math.max(1e-12, energy(clean, a, b))
  console.log(
    `  ${(a / RATE).toFixed(1).padStart(6)}  ${(n / RATE).toFixed(1).padStart(6)}  ${String(Math.round((bestLag * 1000) / R)).padStart(8)}  ${best.toFixed(2).padStart(5)}  ${db(energy(mic, a, b) / n).padStart(9)} ${db(energy(ref, a, b) / n).padStart(9)} ${db(erle).padStart(8)}`
  )
}
