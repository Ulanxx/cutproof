// Waveform analysis stays local. All positions are integer mono PCM
// samples until the caption and diagnostic output, so gaps never accumulate drift.
import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { isAbsolute, extname } from 'node:path'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
function check(value, message) {
  if (!value) throw new Error(message)
}

export const rate = 32000
const tick = rate / 200
const sec = (n) => n / rate
const quantile = (a, p) => a.slice().sort((x, y) => x - y)[Math.floor((a.length - 1) * p)]
const span = (pcm, a, b) => pcm.subarray(2 * a, 2 * b)
const raw = ['-f', 's16le', '-ar', '32000', '-ac', '1']

function ff(args, input, maxBuffer, allowNoAudio = false) {
  return new Promise((done, fail) => {
    const child = execFile(
      ffmpeg.path,
      ['-hide_banner', '-nostats', '-nostdin', ...args],
      {
        encoding: 'buffer',
        maxBuffer,
        timeout: 90000,
        killSignal: 'SIGKILL',
      },
      (err, stdout, stderr) => {
        if (!err) return done({ pcm: stdout, log: stderr.toString() })
        // Only this case denotes a valid silent video. Never use partial decodes.
        if (
          allowNoAudio &&
          /Stream map [\x22\x27]?0:a:0[\x22\x27]? matches no streams/i.test(stderr.toString())
        )
          return done({ pcm: Buffer.alloc(0) })
        fail(new Error('无法解码或匹配音频，请检查本地媒体格式。', { cause: err }))
      },
    )
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

// RMS in 5 ms bins. Gate relative to the voice, with conservative limits so a
// quiet consonant won't be mistaken for the middle of a long pause.
function analyse(pcm) {
  const n = pcm.length / 2,
    levels = []
  for (let i = 0; i < n; i += tick) {
    const to = Math.min(n, i + tick)
    let sq = 0
    for (let j = i; j < to; j++) sq += pcm.readInt16LE(j * 2) ** 2
    levels.push(Math.sqrt(sq / (to - i)))
  }
  const ref = Math.max(quantile(levels, 0.93) || 0, levels.reduce((m, s) => Math.max(m, s), 0) * 0.2)
  const gate = Math.min(190, Math.max(16, ref * 0.03))
  const pauses = []
  let first = n,
    last = 0
  for (let i = 0; i < levels.length; i++) {
    if (levels[i] > gate) {
      const at = i * tick
      if (at - last >= tick * 5) pauses.push({ from: last, to: at })
      first = Math.min(first, at)
      last = Math.min(n, at + tick)
    }
  }
  if (last < n) pauses.push({ from: last, to: n })
  return { n, first, last, pauses }
}

// A split through a spoken word keeps the short piece inside the selection
// up to the next quiet interval. Never move the video cut or trim spoken PCM.
function seam(signal, pos, left) {
  if (left ? pos <= signal.first : pos >= signal.last) return { keep: 0, quiet: 0 }
  const near = signal.pauses.find((p) => p.from <= pos && pos <= p.to)
  if (near) return { keep: 0, quiet: left ? pos - near.from : near.to - pos }
  const gaps = signal.pauses.filter((p) => p.to - p.from >= 0.065 * rate)
  const gap = left ? gaps.find((p) => p.from > pos) : gaps.findLast((p) => p.to < pos)
  const inside = gap && (left ? gap.from - pos : pos - gap.to)
  check(
    gap && inside <= 1.2 * rate,
    (left ? '选区起点' : '选区终点') + '附近没有可靠停顿，为防止截断发音，已停止处理。',
  )
  const quiet = Math.min(0.04 * rate, Math.floor((gap.to - gap.from) / 2))
  return { keep: inside + quiet, quiet }
}

// Use a peak threshold here (as in ffmpeg silencedetect), separately from
// the more conservative adaptive RMS gate used to preserve quiet speech.
const speechThreshold = 32768 * 10 ** (-40 / 20)
function quietRun(pcm, at, step, limit) {
  let i = at
  while (i !== limit && Math.abs(pcm.readInt16LE(2 * i)) < speechThreshold) i += step
  return Math.abs(i - at)
}

function insideMargins(pcm, first = 0, end = pcm.length / 2) {
  const entry = quietRun(pcm, first, 1, end)
  if (entry === end - first) return { entry: null, exit: null } // no speech reference
  return { entry, exit: quietRun(pcm, end - 1, -1, first - 1) }
}

function referenceMargins(pcm, first, end, left, right) {
  const m = insideMargins(pcm, first, end)
  if (m.entry === null) return m
  const prior = quietRun(pcm, first - 1, -1, -1)
  const after = quietRun(pcm, end, 1, pcm.length / 2)
  // A pause straddles a cut. Only the portion *inside* the selection is
  // editable. Any outside silence is inevitably present in the final film.
  const minimum = Math.round(0.02 * rate)
  if (left.keep || prior + m.entry < minimum) m.entry = null
  if (right.keep || after + m.exit < minimum) m.exit = null
  return m
}

async function loudnorm(pcm, target, render = false, measured) {
  // Pad only the measurement buffer for short selections. R128 blocks are
  // 400 ms; retain exactly the input sample count for the rendered result.
  const correction = measured
    ? ':measured_I=' +
      measured.input_i +
      ':measured_LRA=' +
      measured.input_lra +
      ':measured_TP=' +
      measured.input_tp +
      ':measured_thresh=' +
      measured.input_thresh +
      ':offset=' +
      measured.target_offset +
      ':linear=true'
    : ''
  const filter = 'loudnorm=I=' + target + ':TP=-1.6:LRA=8:print_format=json' + correction
  const result = await ff(
    [...raw, '-i', 'pipe:0', '-af', filter, ...(render ? [...raw, 'pipe:1'] : ['-f', 'null', '-'])],
    pcm.length < rate ? Buffer.concat([pcm, Buffer.alloc(rate - pcm.length)]) : pcm,
    pcm.length + 131072,
  )
  const report = JSON.parse(result.log.match(/\{\s*"input_i"[^}]+\}/)?.[0] || '{}')
  if (
    render &&
    !measured &&
    Math.abs(Number(report.output_i) - target) > 0.2 &&
    ['input_i', 'input_lra', 'input_tp', 'input_thresh', 'target_offset'].every((k) =>
      Number.isFinite(Number(report[k])),
    )
  )
    return loudnorm(pcm, target, true, report)
  const rendered = result.pcm.subarray(0, pcm.length)
  let output = Number(report.output_i)
  // On short phrases the dynamics pass may leave a level error. Measure the
  // actual resampled data, then apply only the gain allowed by its true peak.
  if (render && measured && Math.abs(output - target) > 0.2) {
    const actual = await loudnorm(rendered, target)
    const gainDB = Math.min(target - actual.input, -1.65 - actual.peak)
    output = actual.input
    if (Number.isFinite(gainDB) && Math.abs(gainDB) > 0.02) {
      const gain = 10 ** (gainDB / 20)
      for (let i = 0; i < rendered.length; i += 2) {
        const sample = Math.round(rendered.readInt16LE(i) * gain)
        rendered.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i)
      }
      output = (await loudnorm(rendered, target)).input
    }
  }
  return {
    pcm: rendered,
    input: Number(report.input_i),
    peak: Number(report.input_tp),
    output,
  }
}

// Decode at most one short guard interval past the remaining capacity.
// Oversize recordings must be rejected, never silently trimmed to fit.
export async function readClip(file, available) {
  const stat = await lstat(file).catch(() => null)
  check(stat?.isFile() && stat.size > 0, '请选择本地 WAV 配音文件')
  const limit = available + Math.floor(rate / 10)
  const { pcm } = await ff(
    [
      '-v',
      'error',
      '-xerror',
      '-max_alloc',
      '134217728',
      '-protocol_whitelist',
      'file',
      '-f',
      'wav',
      '-i',
      file,
      '-map',
      '0:a:0',
      '-t',
      String(sec(limit)),
      ...raw,
      'pipe:1',
    ],
    undefined,
    2 * limit + 131072,
  )
  check(pcm.length && pcm.length % 2 === 0, 'WAV 中没有可用的音频采样')
  if (pcm.length > 2 * available)
    throw Object.assign(Error('配音总时长超过选区，未裁切录音'), {
      code: 'VOICE_OVERFLOW',
      diagnostics: {
        remainingSeconds: sec(available),
        clipSecondsAtLeast: sec(pcm.length / 2),
        shortenByAtLeastSeconds: sec(pcm.length / 2 - available),
        next: 'Shorten or re-record this line. Measurement stops just beyond the remaining capacity.',
      },
    })
  return pcm
}

export async function analyseSource({ source, start, end, budget }) {
  check(
    typeof source === 'string' &&
      isAbsolute(source) &&
      Number.isFinite(start) &&
      start >= 0 &&
      Number.isFinite(end) &&
      end > start &&
      Number.isSafeInteger(budget) &&
      budget > 0 &&
      Math.abs((end - start) * rate - budget) <= 1,
    '自动衔接需要本机原片和与选区一致的起止时间',
  )
  const file = await lstat(source).catch(() => null)
  check(file?.isFile() && file.size > 0, '请选择本机原片')
  const before = Math.round(Math.min(start, 4) * rate)
  const n = budget + before + 4 * rate
  const { pcm } = await ff(
    [
      '-v',
      'error',
      '-xerror',
      '-max_alloc',
      '134217728',
      '-protocol_whitelist',
      'file',
      ...(extname(source).toLowerCase() === '.wav'
        ? ['-f', 'wav']
        : ['-f', 'mov', '-enable_drefs', '0']),
      '-ss',
      String(sec(Math.max(0, Math.round(start * rate) - before))),
      '-i',
      source,
      '-map',
      '0:a:0',
      '-t',
      String(sec(n)),
      '-af',
      'aresample=32000:first_pts=0',
      ...raw,
      'pipe:1',
    ],
    undefined,
    n * 2 + 131072,
    true,
  )
  // Silent/missing audio is represented by zero samples only inside the cut.
  const full = Buffer.alloc(Math.max(pcm.length, 2 * (before + budget)))
  pcm.copy(full)
  const signal = analyse(full)
  const left = seam(signal, before, true),
    right = seam(signal, before + budget, false)
  check(left.keep + right.keep < budget, '选区内没有完整停顿，请扩大选区至一句话前后。')
  const head = span(full, before, before + left.keep)
  const tail = span(full, before + budget - right.keep, before + budget)
  const room = signal.pauses
    .filter((p) => p.from > 0 && p.to < signal.n)
    .map((p) => p.to - p.from)
    .filter((d) => d >= 0.075 * rate && d <= 0.8 * rate)
  const pause = Math.max(0.12 * rate, Math.min(0.42 * rate, quantile(room, 0.6) || 0.24 * rate))
  const neighbors = Buffer.concat([span(full, 0, before), span(full, before + budget, signal.n)])
  let reference = neighbors.length >= rate ? (await loudnorm(neighbors, -15)).input : NaN
  // Prefer the voice actually being replaced when there is enough material.
  // Keep the surrounding level for silence, very short cuts or loud outliers.
  if (budget >= rate) {
    const local = (await loudnorm(span(full, before, before + budget), -15)).input
    if (Number.isFinite(local) && (!Number.isFinite(reference) || Math.abs(local - reference) <= 2))
      reference = local
  }
  if (!Number.isFinite(reference) && signal.last > 0) reference = (await loudnorm(full, -15)).input
  const target = Number.isFinite(reference) ? Math.max(-40, Math.min(-8, reference)) : -15
  const margins = referenceMargins(full, before, before + budget, left, right)
  return { head, tail, left, right, pause, reference, target, margins }
}

function gapsFor(parts, source, free, edges) {
  const { left, right, pause } = source
  const weights = [Math.max(0.02 * rate, pause - left.quiet - parts[0].first)]
  for (let i = 1; i < parts.length; i++) {
    const prev = parts[i - 1]
    const goal = pause * (/[。！？.!?]$/.test(prev.text) ? 1.5 : 1)
    // Every saved speech file includes its own head and tail. Allocate less
    // new silence at an already long break, especially inside a sentence.
    weights.push(Math.max(0.04 * rate, goal - (prev.n - prev.last) - parts[i].first))
  }
  const last = parts.at(-1)
  weights.push(Math.max(0.035 * rate, pause - right.quiet - (last.n - last.last)))
  // A generous selection shouldn't start with a long wait. Preserve room for
  // the next sentence while distributing excess time between spoken clauses.
  const total = weights.reduce((a, b) => a + b, 0)
  let firstGap = edges?.[0] ?? Math.round(weights[0] * Math.min(1, free / total))
  let lastGap = edges?.[1] ?? Math.round(weights.at(-1) * Math.min(1, free / total))
  if (firstGap + lastGap > free) {
    firstGap = Math.round((free * firstGap) / (firstGap + lastGap))
    lastGap = free - firstGap
  }
  if (parts.length === 1) return [firstGap, free - firstGap]
  const inside = weights.slice(1, -1),
    available = free - firstGap - lastGap
  const insideWeight = inside.reduce((a, b) => a + b, 0)
  let used = 0,
    sum = 0
  const middle = inside.map((w) => {
    sum += w
    const end = Math.round((available * sum) / insideWeight),
      gap = end - used
    used = end
    return gap
  })
  return [firstGap, ...middle, lastGap]
}

async function alignGaps(parts, source, size, free) {
  let gaps = gapsFor(parts, source, free)
  const assembled = Buffer.alloc(2 * size)
  const ref = source.margins ?? { entry: null, exit: null }
  let best
  // Normalizing shifts the apparent onset of low-level speech. Measure the
  // leveled result; redistribute only added silence and retry with the exact
  // same input samples. Keep the best pass if a noise peak makes it oscillate.
  for (let pass = 1; pass <= 3; pass++) {
    assembled.fill(0)
    let pos = 0
    for (const [i, part] of parts.entries()) {
      pos += gaps[i]
      part.pcm.copy(assembled, 2 * pos)
      pos += part.n
    }
    const leveled = await loudnorm(assembled, source.target, true)
    check(
      leveled.pcm.length === assembled.length && Number.isFinite(leveled.output),
      '配音响度匹配失败，请检查录音电平',
    )
    const actual = insideMargins(leveled.pcm)
    const delta = (key) =>
      ref[key] === null || actual[key] === null
        ? 0
        : Math.max(Math.ceil(rate * 0.012), ref[key]) - actual[key]
    const entry = delta('entry'),
      exit = delta('exit')
    const error = Math.max(Math.abs(entry), Math.abs(exit))
    if (!best || error < best.error) best = { gaps, leveled, error, pass, actual }
    if (error <= 0.001 * rate) break
    const next = gapsFor(parts, source, free, [
      Math.max(0, gaps[0] + entry),
      Math.max(0, gaps.at(-1) + exit),
    ])
    if (next.every((n, i) => n === gaps[i])) break
    gaps = next
  }
  return best
}

// A recorded speech unit can contain the beginning of the next sentence. Move
// that short introductory clause to its next subtitle, never to another WAV.
function fixBoundaries(parts, cues) {
  let moved = 0,
    combined = 0
  const join = []
  for (let i = 0; i < cues.length - 1; i++) {
    const c = cues[i],
      next = cues[i + 1]
    const m = c.text.match(/^(.+[。！？!?])(\s*[\p{Script=Han}]{1,2}[，,、])$/u)
    if (!m) continue
    const p = parts[i],
      count = m[2].match(/\p{Script=Han}/gu).length
    const span = p.last - p.first
    const expected = (span * count) / (p.text.match(/\p{Script=Han}/gu)?.length || count)
    const candidates = p.pauses.filter(
      ({ from, to }) =>
        from > p.first + span * 0.32 &&
        p.last - to >= 0.055 * rate * count &&
        p.last - to <= Math.max(0.72 * rate * count, expected * 2),
    )
    const score = (g) => g.to - g.from - 0.3 * Math.abs(p.last - g.to - expected)
    const best = candidates.sort((a, b) => score(b) - score(a))[0]
    // If the consonants run together, share one cue across the two phrases
    // rather than attach a dangling word to its predecessor or invent an onset.
    if (!best) {
      join.push(i)
      continue
    }
    c.text = m[1]
    c.end = sec(p.at + best.from)
    next.text = m[2] + next.text
    next.start = sec(p.at + best.to)
    moved++
  }
  for (const i of join.reverse()) {
    cues[i].text += cues[i + 1].text
    cues[i].end = cues[i + 1].end
    cues.splice(i + 1, 1)
    combined++
  }
  for (let i = 1; i < cues.length; i++) {
    if (cues[i].start - cues[i - 1].end <= 0.065) cues[i - 1].end = cues[i].start
  }
  return { moved, combined }
}

export async function matchAudio({ clips, source, budget }) {
  const parts = clips.map((clip) => ({ ...clip, ...analyse(clip.pcm) }))
  check(
    parts.every((p) => p.first < p.last),
    '配音未检测到发音，请换一段录音',
  )
  const { head, tail, target } = source
  const size = budget - (head.length + tail.length) / 2
  const free = size - parts.reduce((a, p) => a + p.n, 0)
  check(free >= 0, '保留切口原声后，选区容不下新旁白。请将切点移至停顿处、缩短文案或扩大选区。')
  const { gaps, leveled, actual, pass } = await alignGaps(parts, source, size, free)
  const lead = head.length / 2
  let cursor = 0
  const cues = parts.map((part, i) => {
    cursor += gaps[i]
    part.at = cursor + lead
    cursor += part.n
    return {
      start: sec(part.at + part.first),
      end: sec(part.at + part.last),
      text: part.text,
    }
  })
  const repairs = fixBoundaries(parts, cues)
  const edgeDelta = (k) =>
    source.margins?.[k] == null || actual[k] === null ? null : sec(actual[k] - source.margins[k])
  const pcm = Buffer.concat([head, leveled.pcm, tail])
  return {
    pcm,
    cues,
    audioMatch: {
      sourceLUFS: Number.isFinite(source.reference) ? source.reference : null,
      targetLUFS: target,
      outputLUFS: leveled.output,
      keptHead: sec(lead),
      keptTail: sec(tail.length / 2),
      alignmentPass: pass,
      entryDelta: edgeDelta('entry'),
      exitDelta: edgeDelta('exit'),
      gaps: gaps.map(sec),
      ...repairs,
      voiceSeconds: sec(size - free),
      rate: 1,
    },
  }
}
