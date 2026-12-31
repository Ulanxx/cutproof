import test from 'node:test'
import { strict as assert } from 'node:assert'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { audioCheck } from '../core/audio-check.mjs'

const require = createRequire(import.meta.url)
const ff = process.env.FFMPEG || require('@ffmpeg-installer/ffmpeg').path
const sr = 48000,
  fps = 24
// Synthetic PCM. Both cuts land away from stream start and the first is
// beyond the pre-roll so the bounded input seek is exercised.
const head = 7.25,
  tail = 11.75,
  duration = 18
const params = { ff, first: head * fps, end: tail * fps, fps }
function fixture(
  folder,
  { gain = 0.2, entry = true, exitMargin = 0.18, hole = false, muteHead = false } = {},
) {
  const f = join(folder, randomUUID() + '.wav')
  const n = sr * duration,
    buffer = Buffer.alloc(44 + n * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + n * 2, 4)
  buffer.write('WAVEfmt ', 8)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(sr, 24)
  buffer.writeUInt32LE(sr * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(n * 2, 40)
  for (let i = 0; i < n; i++) {
    const t = i / sr
    const silent =
      (entry && Math.abs(t - head) < 0.18) ||
      (t >= tail - exitMargin && t < tail + 0.18) ||
      (hole && t > head + 1 && t < head + 2.5) ||
      (muteHead && t < head)
    if (!silent) {
      const amp = t >= head && t < tail ? gain : 0.2
      buffer.writeInt16LE(Math.round(32767 * amp * Math.sin(2 * Math.PI * 600 * t)), 44 + i * 2)
    }
  }
  writeFileSync(f, buffer)
  return f
}
function check(t, changed = {}) {
  const root = mkdtempSync(join(tmpdir(), 'audio-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = fixture(root),
    output = fixture(root, changed)
  return audioCheck({ ...params, source, output })
}
const codes = (r) => r.issues.map((x) => x.code)
test('matching cuts and levels pass with sample times in the original timebase', (t) => {
  const r = check(t)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert(Math.abs(r.output.entry.gap - 0.36) < 0.002)
  assert(Math.abs(r.output.exit.start - (tail - 0.18)) < 0.002)
  assert(Math.abs(r.output.entry.after - 0.18) < 0.002)
  assert.equal(r.delta.insertLU, 0)
  assert(Math.abs(r.output.insert.dBTP + 13.98) < 0.1)
  assert.equal(JSON.parse(JSON.stringify(r)).ok, true)
})
test('detect softer insert and extended trailing pause', (t) => {
  const r = check(t, { gain: 0.05, exitMargin: 1.4 })
  assert(codes(r).includes('AUDIO_LEVEL'), JSON.stringify(r))
  assert(codes(r).includes('AUDIO_GAP'))
  assert(r.delta.insertLU < -10 && r.delta.exit > 1)
})
test('active speech at the cut, internal silence, and true-peak risk fail', (t) => {
  const r = check(t, { gain: 1, entry: false, hole: true })
  for (const code of ['AUDIO_PEAK', 'AUDIO_CUT_RISK', 'AUDIO_INTERNAL_GAP'])
    assert(codes(r).includes(code), JSON.stringify(r))
})
test('unmeasurable audio fails closed', (t) => {
  const r = check(t, { gain: 0, muteHead: true })
  assert(codes(r).includes('AUDIO_SILENT'))
  assert(codes(r).includes('AUDIO_CONTEXT'))
  assert.equal(r.output.insert.lufs, null)
})
test('invalid frame intervals and missing audio are not passed', () => {
  assert.throws(() => audioCheck({ ...params, end: params.first }), RangeError)
  const r = audioCheck({ ...params, source: '/not-found/file.wav', output: '/not-found/file.wav' })
  assert.equal(r.ok, false)
  assert(codes(r).includes('AUDIO_DECODE'))
})
test('full-file comparison has no false cuts at stream boundaries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'audio-check-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = fixture(root)
  const r = audioCheck({ ff, source, output: source, first: 0, end: duration * fps, fps })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.source.pre.lufs, null)
  assert.equal(r.source.post.lufs, null)
})
