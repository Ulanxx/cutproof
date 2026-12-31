import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contiguous, decisions, reflow } from '../core/repair.mjs'
import { inspectSrt } from '../core/video-check.mjs'

test('修复两端的语音间隙，保留全部发声样本和总长度', () => {
  const rate = 48000
  const src = Buffer.alloc(rate * 4 * 4)
  const f = new Float32Array(src.buffer)
  const cues = [
    { start: 0.4, end: 1, text: '第一句。' },
    { start: 1.5, end: 2.1, text: '第二句。' },
    { start: 2.6, end: 3.4, text: '第三句。' },
  ]
  for (const [i, c] of cues.entries())
    f.fill(0.25 * (i + 1), Math.round(c.start * rate), Math.round(c.end * rate))
  const { audio, offsets } = reflow(src, cues, 0, 4, { entry: 0.1, exit: 0.2 }, 30)
  const g = new Float32Array(audio.buffer)
  assert.deepEqual(offsets, [-0.1, 0.05, 0.2])
  assert.equal(audio.length, src.length)
  assert.deepEqual(g.filter(Boolean), f.filter(Boolean))
  for (const [i, c] of cues.entries())
    assert.equal(g.indexOf(0.25 * (i + 1)), Math.round((c.start + offsets[i]) * rate))
  const next = contiguous(cues, offsets, 120, 30)
  assert.equal(next[0].start, 0)
  assert.equal(next.at(-1).end, 4)
  assert(next.every((c, i) => !i || c.start === next[i - 1].end))
  assert.deepEqual(
    next.map((c) => c.text),
    cues.map((c) => c.text),
  )
})
test('无法保证字音完整时拒绝重排', () => {
  const src = Buffer.alloc(4 * 48000)
  new Float32Array(src.buffer).fill(0.4)
  assert.throws(() => reflow(src, [{ start: 0, end: 1 }], 0, 1, { entry: 0.1, exit: 0.1 }, 24), /静音/)
})
test('风险项阻断交付，单纯节奏误差走自动修复', () => {
  const audio = { delta: { entry: 0, exit: 0.07, insertLU: 0 }, issues: [] }
  const video = { ok: true, issues: [] }
  const policy = decisions({ audio, video }, 30)
  assert(policy.align && policy.required && !policy.stop.length)
  audio.issues.push({ code: 'AUDIO_CUT_RISK' })
  assert(decisions({ audio, video }, 30).stop.length)
})
test('自动拦截旧字幕残片和句首引导词错位', () => {
  const srt =
    '1\n00:00:00,980 --> 00:00:01,000\n残片\n\n2\n00:00:01,000 --> 00:00:02,000\n演示。看，\n\n3\n00:00:02,000 --> 00:00:03,000\n图案。'
  const issues = []
  inspectSrt({ srt, sourceSrt: srt, narration: '演示。看，图案。', first: 25, end: 75, fps: 25 }, issues)
  assert.deepEqual(
    issues.map((i) => i.code),
    ['FLASH', 'ORPHAN'],
  )
})
