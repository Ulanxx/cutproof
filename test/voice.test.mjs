import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { prepareVoice } from '../core/voice.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'cutproof-voice-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const file = (name) => join(root, name)
  function ff(...args) {
    return execFileSync(ffmpeg.path, ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args])
  }
  function wav(name, duration, ranges, { hz = 32000, channels = 1, level = 0.23 } = {}) {
    const dst = file(name + '.wav')
    const samples = Math.round(hz * duration)
    const raw = Buffer.alloc(samples * channels * 2)
    for (const [start, end] of ranges) {
      for (let i = Math.round(start * hz); i < Math.round(end * hz); i++) {
        const value = Math.round(level * 32767 * Math.sin((2 * Math.PI * 480 * i) / hz))
        for (let channel = 0; channel < channels; channel++)
          raw.writeInt16LE(value, 2 * (i * channels + channel))
      }
    }
    execFileSync(
      ffmpeg.path,
      ['-v', 'error', '-f', 's16le', '-ar', String(hz), '-ac', String(channels), '-i', 'pipe:0', dst],
      { input: raw },
    )
    return dst
  }
  function film(sound, duration) {
    const path = file('source.mp4')
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=c=gray:s=96x64:r=25:d=' + duration,
      ...(sound ? ['-i', sound, '-c:a', 'aac', '-b:a', '128k'] : ['-an']),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-threads',
      '1',
      path,
    )
    return path
  }
  return { wav, film, output: file('fitted.wav') }
}

test('fits different sample rates to the reference, aligns asymmetric margins and repairs caption joins', async (t) => {
  const { wav, film, output } = fixture(t)
  const source = film(
    wav('reference', 6, [
      [0, 0.86],
      [1.1, 2.4],
      [2.66, 3.62],
      [3.98, 4.7],
      [5.25, 6],
    ]),
    6,
  )
  const first = wav(
    'one',
    1.65,
    [
      [0.03, 1.1],
      [1.32, 1.59],
    ],
    { hz: 44100, channels: 2, level: 0.07 },
  )
  const next = wav('two', 1.5, [[0.05, 1.44]], { hz: 48000, level: 0.06 })
  const clips = [
    { text: '这是字幕开头。看，', file: first },
    { text: '接着显示这句话。', file: next },
  ]
  const before = structuredClone(clips)
  const { cues, audioMatch: m } = await prepareVoice({
    source,
    start: 1,
    end: 5,
    fps: 25,
    output,
    clips,
  })
  assert.deepEqual(clips, before)
  assert.deepEqual(
    cues.map((c) => c.text),
    ['这是字幕开头。', '看，接着显示这句话。'],
  )
  assert.equal(cues[0].start, 0)
  assert.equal(cues[1].end, 4)
  assert.equal(cues[0].end, cues[1].start)
  assert.equal(cues[1].start * 25, Math.round(cues[1].start * 25))
  assert.equal(m.moved, 1)
  assert.equal(m.rate, 1)
  assert.equal(m.voiceSeconds, 3.15)
  assert.ok(m.alignmentPass > 1)
  assert.ok(
    Number.isFinite(m.sourceLUFS) && Math.abs(m.sourceLUFS - m.outputLUFS) < 0.5,
    JSON.stringify(m),
  )
  assert.ok(m.entryDelta !== null && m.exitDelta !== null)
  assert.ok(Math.abs(m.entryDelta) < 0.01 && Math.abs(m.exitDelta) < 0.01, JSON.stringify(m))
  // Re-measure decoded samples independently of the fit diagnostics.
  const meter = spawnSync(
    ffmpeg.path,
    ['-hide_banner', '-nostdin', '-i', output, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'],
    { encoding: 'utf8' },
  )
  assert.equal(meter.status, 0, meter.stderr)
  const levels = JSON.parse(meter.stderr.match(/\{\s*"input_i"[^}]+\}/)[0])
  assert.ok(Math.abs(Number(levels.input_i) - m.sourceLUFS) < 0.5)
  assert.ok(Number(levels.input_tp) < -1)
  const result = readFileSync(output)
  assert.equal(result.toString('ascii', 0, 4), 'RIFF')
  assert.equal(result.readUInt32LE(24), 32000)
  assert.equal(result.readUInt16LE(22), 1)
  assert.equal(result.readUInt16LE(34), 16)
  assert.equal(result.length, 44 + 4 * 32000 * 2)
  assert.equal(result.readUInt32LE(40), result.length - 44)
})

test('keeps original speech around both cut points and confines subtitles to the new lines', async (t) => {
  const { wav, output } = fixture(t)
  const source = wav('source', 6, [
    [0, 1.2],
    [1.44, 3.1],
    [3.32, 4.48],
    [4.86, 6],
  ])
  const clip = wav('new', 1.6, [[0.04, 1.57]])
  const { cues, audioMatch: m } = await prepareVoice({
    source,
    start: 1,
    end: 5,
    fps: 30,
    clips: [
      { text: 'First line.', file: clip },
      { text: 'Second line.', file: clip },
    ],
    output,
  })
  assert.ok(m.keptHead > 0.19 && m.keptHead < 0.26)
  assert.ok(m.keptTail > 0.13 && m.keptTail < 0.21)
  assert.ok(cues[0].start >= m.keptHead && cues.at(-1).end <= 4 - m.keptTail)
  const actual = readFileSync(output).subarray(44)
  const decoded = execFileSync(ffmpeg.path, ['-v', 'error', '-i', source, '-f', 's16le', 'pipe:1'])
  const expected = decoded.subarray(64000, 5 * 64000)
  assert.ok(actual.subarray(0, 10000).equals(expected.subarray(0, 10000)))
  assert.ok(actual.subarray(-8000).equals(expected.subarray(-8000)))
})

test('uses fallback loudness for silent video and combines unseparated lead-ins without altering speech', async (t) => {
  const { wav, film, output } = fixture(t)
  const source = film(null, 4)
  const file = wav('unit', 1.25, [[0, 1.25]])
  const clips = [
    { text: '这是一段话。听，', file },
    { text: '下一段。', file },
  ]
  const result = await prepareVoice({ source, start: 0, end: 4, fps: 25, clips, output })
  assert.equal(result.audioMatch.sourceLUFS, null)
  assert.equal(result.audioMatch.targetLUFS, -15)
  assert.equal(result.audioMatch.combined, 1)
  assert.equal(result.cues.length, 1)
  assert.equal(result.cues[0].text, clips.map((c) => c.text).join(''))
  assert.equal(result.audioMatch.voiceSeconds, 2.5)
})

test('rejects silent, invalid, oversized and remote input and never overwrites files', async (t) => {
  const { wav, output } = fixture(t)
  const source = wav('silence', 3, [])
  const file = wav('line', 1.5, [[0.05, 1.47]])
  const params = { source, start: 0, end: 2, fps: 24, output }
  const clip = { file, text: 'A line.' }
  const run = (clips) => prepareVoice({ ...params, clips })
  await assert.rejects(run([]), /至少一条/)
  await assert.rejects(run([{ ...clip, text: ' ' }]), /对应文本/)
  await assert.rejects(run([{ ...clip, file: 'https://invalid.example/remote.wav' }]), /本地文件路径/)
  await assert.rejects(run([clip, clip]), /超过选区/)
  await assert.rejects(
    prepareVoice({ ...params, end: 3, clips: [{ ...clip, file: source }] }),
    /未检测到发音/,
  )
  assert.equal(existsSync(output), false)
  writeFileSync(output, 'keep')
  await assert.rejects(run([{ ...clip, file: output }]), /无法解码/)
  await assert.rejects(run([clip]), { code: 'EEXIST' })
  assert.equal(readFileSync(output, 'utf8'), 'keep')
})

test('refuses to cut through uninterrupted speech without a safe pause', async (t) => {
  const { wav, output } = fixture(t)
  const source = wav('continuous', 6, [[0, 6]])
  const file = wav('line', 1.2, [[0.1, 1.15]])
  await assert.rejects(
    prepareVoice({ source, start: 1, end: 5, fps: 30, clips: [{ text: 'Short.', file }], output }),
    /没有可靠停顿/,
  )
  assert.equal(existsSync(output), false)
})
