import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, createReadStream } from 'node:fs'

import ffmpeg from '@ffmpeg-installer/ffmpeg'
import canvas from '@napi-rs/canvas'
export const ff = ffmpeg.path
export { canvas }
export const read = (path) => readFileSync(path, 'utf8')
export async function hash(path) {
  const h = createHash('sha256')
  for await (const part of createReadStream(path)) h.update(part)
  return h.digest('hex')
}
export const inp = (file) => [
  '-threads',
  '2',
  '-protocol_whitelist',
  'file',
  '-f',
  'mov',
  '-enable_drefs',
  '0',
  '-i',
  file,
]
export const args = [
  '-v',
  'error',
  '-nostdin',
  '-hide_banner',
  '-xerror',
  '-nostats',
  '-filter_complex_threads',
  '2',
]
export function media(cmd, opts = {}) {
  const r = spawnSync(ff, [...args, ...cmd], { maxBuffer: 32 * 1024 * 1024, timeout: 240000, ...opts })
  if (r.status !== 0) throw Error(r.stderr?.toString().slice(-700) || r.error || '转码失败')
  return r.stdout
}
export function parse(srt) {
  if (!srt.trim()) return []
  const sec = (s) => {
    const m = s.match(/^(\d+):(\d+):(\d+)[,.](\d{3})$/)
    if (!m) throw Error('字幕时间格式无效')
    return +m[1] * 3600 + +m[2] * 60 + Number(m[3]) + m[4] / 1000
  }
  return srt
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((c) => {
      const [id, stamp, ...words] = c.split(/\r?\n/)
      const [a, b] = stamp.split(/\s+-->\s+/)
      return { id: +id, start: sec(a), end: sec(b), text: words.join('').trim() }
    })
}
