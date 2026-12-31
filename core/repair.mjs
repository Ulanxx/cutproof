import { join } from 'node:path'
import { renderRetake } from './render.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { media, inp, parse } from './common.mjs'

// A second pass may move whole phrases across existing silence. It may not
// alter playback rate, change the detected video boundaries or split words.
const hz = 48000
const samples = (t) => Math.round(t * hz)
const seconds = (n) => n / hz
export function decisions({ audio, video }, fps) {
  const stop = [...audio.issues, ...video.issues].filter((i) =>
    [
      'AUDIO_DECODE',
      'AUDIO_CUT_RISK',
      'AUDIO_SILENT',
      'AUDIO_CONTEXT',
      'AUDIO_INTERNAL_GAP',
      'ORPHAN',
      'CAPTION_COPY',
      'VIDEO_TIMING',
    ].includes(i.code),
  )
  const align = ['entry', 'exit'].some((side) => Math.abs(audio.delta[side]) > 1 / fps)
  const level = Math.abs(audio.delta.insertLU) > 0.5 || audio.issues.some((i) => i.code === 'AUDIO_PEAK')
  const repaint = !video.ok
  return { stop, align, level, repaint, required: align || level || repaint }
}
export function reflow(pcm, cues, a, b, { entry, exit }, fps) {
  const n = pcm.length / 4
  const floats = new Float32Array(pcm.buffer, pcm.byteOffset, n)
  const spans = []
  // Find sustained quiet, not an isolated zero crossing inside a syllable.
  for (let i = 0, j = 0; i <= n; i++) {
    if (i < n && Math.abs(floats[i]) < 0.01) continue
    if (i - j >= 0.065 * hz) spans.push([j, i])
    j = i + 1
  }
  const first = spans.find(([l]) => l === 0),
    last = spans.find(([, r]) => r === n)
  if (!first || !last) throw Error('接点缺少可用静音，不能无损重排')
  const deltas = [-entry, exit].map((d) => (Math.abs(d) > 1 / fps ? samples(d) : 0))
  const silence = samples(0.014)
  const points = [0],
    offsets = [],
    between = []
  for (let i = 1; i < cues.length; i++) {
    const center = samples((cues[i - 1].end + cues[i].start) / 2)
    const quiet = spans
      .filter(([l, r]) => l > points.at(-1) && r < n && l < center + hz * 0.08 && r > center - hz * 0.08)
      .sort(([l, r], [x, y]) => Math.abs((l + r) / 2 - center) - Math.abs((x + y) / 2 - center))[0]
    if (!quiet) throw Error('字幕间找不到可安全分开的语音间隙')
    points.push(Math.round((quiet[0] + quiet[1]) / 2))
    between.push(quiet)
  }
  if (cues.length < 2) throw Error('该段没有可用于重分配的句间静音')
  points.push(n)
  const out = Buffer.alloc(pcm.length)
  const blocks = []
  for (let i = 0; i < cues.length; i++) {
    const offset = Math.round(deltas[0] + ((deltas[1] - deltas[0]) * i) / (cues.length - 1))
    offsets.push(offset)
    const l = (i ? between[i - 1][1] : first[1]) - silence
    const r = (i === cues.length - 1 ? last[0] : between[i][0]) + silence
    if (l + offset < 0 || r + offset > n || l + offset < (blocks.at(-1)?.end || 0) || r <= l)
      throw Error('停顿余量不足，已拒绝截断配音')
    const dest = new Float32Array(out.buffer, out.byteOffset, n)
    for (let j = l; j < r; j++)
      dest[j + offset] = floats[j] * Math.min(1, (j - l) / (silence / 2), (r - j - 1) / (silence / 2))
    blocks.push({ start: l + offset, end: r + offset })
  }
  return { audio: out, offsets: offsets.map(seconds) }
}
export function contiguous(cues, offsets, frames, fps) {
  const ends = [0]
  for (let i = 1; i < cues.length; i++) {
    // Hand off the caption late in the measured pause, just before the next voice.
    const prev = cues[i - 1].end + offsets[i - 1],
      next = cues[i].start + offsets[i]
    const frame = Math.round((prev + (next - prev) * 0.7) * fps)
    if (frame <= ends.at(-1) || frame >= frames) throw Error('字幕无法按帧对齐')
    ends.push(frame)
  }
  ends.push(frames)
  return cues.map(({ text }, i) => ({ start: ends[i] / fps, end: ends[i + 1] / fps, text }))
}

export async function repair({
  source,
  sourceSrt,
  insert,
  output,
  srt,
  scene,
  audit,
  plan,
  dest,
  progress = false,
}) {
  if (plan.stop.length) throw Error('自动修复存在截字或内容变化风险，保留诊断')
  const { first, end, count, fps } = scene
  const a = first / fps,
    b = end / fps
  const work = mkdtempSync(join(dest, 'retry-'))
  try {
    const cues = parse(srt)
      .filter((c) => c.start >= a - 0.001 && c.end <= b + 0.001)
      .map((c) => ({ ...c, start: c.start - a, end: c.end - a }))
    if (!cues.length) throw Error('没有可信的字幕可用于修复')
    const voice = join(work, 'voice.wav')
    const pcm = media(
      [
        ...inp(output),
        '-vn',
        '-map',
        '0:a:0',
        '-af',
        'aresample=' +
          hz +
          ':first_pts=0,atrim=start_sample=' +
          samples(a) +
          ':end_sample=' +
          samples(b),
        '-ac',
        '1',
        '-ar',
        String(hz),
        '-f',
        'f32le',
        'pipe:1',
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    )
    if (pcm.length !== 4 * (samples(b) - samples(a))) throw Error('语音长度与画面不符')
    const { audio, offsets } = plan.align
      ? reflow(pcm, cues, a, b, audit.audio.delta, fps)
      : { audio: pcm, offsets: cues.map(() => 0) }
    const norm = plan.level
      ? [
          '-af',
          'loudnorm=I=' +
            Math.max(-40, Math.min(-8, audit.audio.source.insert.lufs)) +
            ':TP=-1.7:LRA=8,aresample=' +
            hz +
            ',apad,atrim=end_sample=' +
            audio.length / 4,
        ]
      : []
    media(
      [
        '-f',
        'f32le',
        '-ar',
        String(hz),
        '-ac',
        '1',
        '-i',
        'pipe:0',
        ...norm,
        '-ar',
        String(hz),
        '-c:a',
        'pcm_s24le',
        voice,
      ],
      { input: audio },
    )
    const updated = contiguous(cues, offsets, count, fps)
    const rendered = join(dest, 'retry.mp4')
    const result = await renderRetake({
      source,
      sourceSrt,
      voice,
      insert,
      output: rendered,
      start: a,
      end: b,
      style: 'focus',
      progress,
      burn: true,
      cues: updated,
    })
    return {
      output: rendered,
      srt: result.srt,
      offsets,
      cues: updated,
      verification: result.verification,
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}
