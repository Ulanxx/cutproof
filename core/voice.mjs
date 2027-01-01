import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { analyseSource, matchAudio, rate, readClip } from './voice-fit.mjs'

// Hand off the highlight in the pause before the next phrase. Join only
// speech-sized gaps, leaving intentional long holds and cut speech alone.
function focusCues(cues, duration, fps, match) {
  const copy = cues.map((c) => ({ ...c }))
  if (!copy.length) return copy
  if (!match?.keptHead && copy[0].start <= 0.5) copy[0].start = 0
  if (!match?.keptTail && duration - copy.at(-1).end <= 0.5) copy.at(-1).end = duration
  for (let i = 1; i < copy.length; i++) {
    const a = copy[i - 1],
      b = copy[i],
      gap = b.start - a.end
    if (gap < 0 || gap > 0.8) continue
    const boundary = Math.round((a.end + 0.7 * gap) * fps) / fps
    if (boundary > a.start && boundary < b.end) a.end = b.start = boundary
  }
  return copy
}

function wave(pcm) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function localPath(path) {
  if (
    typeof path !== 'string' ||
    !path.trim() ||
    path.includes('\0') ||
    /^[a-z][a-z+.-]*:\/\//i.test(path)
  )
    throw new TypeError('请输入本地文件路径')
  return resolve(path)
}

/**
 * Fit local WAV recordings into the half-open source interval [start, end).
 * All public times, including cue positions relative to the insert, are seconds.
 * A new mono 32 kHz signed 16-bit WAV is written only after a successful fit.
 */
export async function prepareVoice({ source, start, end, fps, clips, output }) {
  if (
    !Number.isFinite(fps) ||
    fps <= 0 ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start
  )
    throw new RangeError('需要有效帧率和起止秒数')
  const duration = end - start
  const budget = Math.round(duration * rate)
  if (budget < 1 || budget > rate * 600) throw new RangeError('配音窗口须在 1 个采样至 10 分钟之间')
  if (!Array.isArray(clips) || !clips.length) throw new TypeError('请提供至少一条本地配音和对应文本')
  const target = localPath(output)
  const media = localPath(source)
  const inputs = clips.map((clip) => {
    if (typeof clip?.text !== 'string' || !clip.text.trim())
      throw new TypeError('每条配音都需要对应文本')
    return { text: clip.text, file: localPath(clip.file) }
  })
  const recordings = []
  let available = budget
  for (const { text, file } of inputs) {
    const pcm = await readClip(file, available).catch((error) => {
      if (error.diagnostics) error.diagnostics.clipIndex = recordings.length
      throw error
    })
    recordings.push({ text, pcm })
    available -= pcm.length / 2
  }
  const context = await analyseSource({ source: media, start, end, budget })
  const fit = await matchAudio({ clips: recordings, source: context, budget })
  const cues = focusCues(fit.cues, duration, fps, fit.audioMatch)
  if (fit.pcm.length !== budget * 2) throw new Error('配音采样数与选区不一致')
  await writeFile(target, wave(fit.pcm), { mode: 0o600, flag: 'wx' })
  return { cues, audioMatch: fit.audioMatch }
}
