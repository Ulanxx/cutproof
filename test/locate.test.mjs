import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { locate } from '../core/locate.mjs'

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'scene-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return (name) => join(dir, name + '.mp4')
}
const generate = (file, ...args) =>
  execFileSync(ffmpeg.path, [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    ...args,
    '-an',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-threads',
    '2',
    '-preset',
    'ultrafast',
    '-crf',
    '16',
    file,
  ])
const pattern = 'smptebars=size=320x180:rate=24:duration=1'
function fixture(t) {
  const file = sandbox(t)
  generate(file('pattern'), '-f', 'lavfi', '-i', pattern)
  generate(file('blank'), '-f', 'lavfi', '-i', 'color=c=black:size=320x180:rate=24:duration=1')
  return file
}
test('两个等长候选只匹配视觉相似的镜头，插入前导帧后仍找到正确位置', (t) => {
  const file = fixture(t)
  const source = file('source')
  const insert = file('replacement')
  generate(insert, '-f', 'lavfi', '-i', pattern, '-vf', 'drawbox=x=88:y=40:w=50:h=55:color=red:t=fill')
  generate(
    source,
    '-i',
    file('blank'),
    '-i',
    file('pattern'),
    '-filter_complex',
    '[0:v][1:v]concat=n=2:v=1:a=0',
  )
  const found = locate({ source, insert })
  assert.equal(found.evidence.candidates.length, 2)
  assert.deepEqual(
    [found.first, found.end, found.count, found.fps, found.total, found.width, found.height],
    [24, 48, 24, 24, 48, 320, 180],
  )
  const extended = file('shifted')
  generate(extended, '-i', source, '-vf', 'tpad=start_mode=clone:start=13')
  const moved = locate({ source: extended, insert, ff: ffmpeg.path })
  assert.deepEqual([moved.first, moved.end], [found.first + 13, found.end + 13])
})
test('多个重复镜头或插片无稳定图案均不自动替换', (t) => {
  const file = fixture(t)
  generate(
    file('twins'),
    '-i',
    file('pattern'),
    '-i',
    file('blank'),
    '-filter_complex',
    '[0:v]split=2[a][b];[a][1:v][b]concat=n=3:v=1:a=0',
  )
  assert.throws(
    () => locate({ source: file('twins'), insert: file('pattern') }),
    (e) => e.code === 'AUTO_LOCATE_UNCERTAIN' && e.evidence.margin < e.evidence.thresholds.minimumMargin,
  )
  assert.throws(() => locate({ source: file('twins'), insert: file('blank') }), /稳定图案/)
})
test('不接受 URL、非 MP4 文件、空文件、符号链接和过大的文件', (t) => {
  const file = sandbox(t)
  writeFileSync(file('fake'), 'invalid-media-header')
  writeFileSync(file('empty'), '')
  symlinkSync(file('fake'), file('link'))
  writeFileSync(file('big'), '')
  truncateSync(file('big'), 256 * 1024 ** 2 + 1)
  const insert = file('fake')
  for (const source of [
    'https://example.invalid/input.mp4',
    'file:///tmp/input.mp4',
    'relative.mp4',
    file('fake') + '.mov',
    file('empty'),
    file('fake'),
    file('link'),
    file('big'),
  ]) {
    assert.throws(() => locate({ source, insert }), { code: 'AUTO_LOCATE_UNCERTAIN' })
  }
})
test('插片帧率、宽高比、时长均需匹配，超过十分钟拒绝分析', (t) => {
  const file = fixture(t)
  for (const [name, size, fps, duration, reason] of [
    ['rate', '320x180', 25, 1, /帧率或宽高比/],
    ['square', '180x180', 24, 1, /帧率或宽高比/],
    ['longer', '320x180', 24, 2, /等长/],
    ['limit', '160x90', 1, 602, /10 分钟/],
  ]) {
    const insert = file(name)
    generate(
      insert,
      '-f',
      'lavfi',
      '-i',
      'smptebars=size=' + size + ':rate=' + fps + ':duration=' + duration,
    )
    assert.throws(() => locate({ source: file('pattern'), insert }), reason)
  }
})
