// Speech-only handoffs. No SRT, edit decisions or reference mix are used.
import { spawnSync } from 'node:child_process'

const rate = 48000
const policy = Object.freeze({
  contextSeconds: 5,
  noiseDBFS: -40,
  minSilence: 0.02,
  minSpeechMargin: 0.012,
  maxGapChange: 0.12,
  maxLoudnessChangeLU: 1.5,
  maxAdjacentLU: 2.5,
  maxSurroundChangeLU: 0.6,
  maxTruePeakDBTP: -0.5,
  maxExtraInternalGap: 0.25,
  internalFloor: 0.8,
})
const seconds = (n) => Number((n / rate).toFixed(6))
const round = (n) => Number(n.toFixed(6))
const finite = (n) => (Number.isFinite(Number(n)) ? Number(n) : null)
const difference = (old, next) => (old == null || next == null ? null : round(next - old))

function measure(file, start, stop, ff) {
  const from = Math.max(0, start - rate * policy.contextSeconds)
  const to = stop + rate * policy.contextSeconds
  const spans = { pre: [from, start], insert: [start, stop], post: [stop, to] }
  const labels = Object.keys(spans).filter((tag) => spans[tag][0] < spans[tag][1])
  const filter = [
    '[0:a:0]aresample=' +
      rate +
      ':first_pts=0,silencedetect=n=' +
      policy.noiseDBFS +
      'dB:d=' +
      policy.minSilence +
      ',asplit=' +
      labels.length +
      labels.map((t) => '[in_' + t + ']').join(''),
    ...labels.map((tag) => {
      const [a, b] = spans[tag]
      return (
        '[in_' +
        tag +
        ']atrim=start_sample=' +
        (a - from) +
        ':end_sample=' +
        (b - from) +
        ',asetpts=PTS-STARTPTS,loudnorm@' +
        tag +
        '=print_format=json[' +
        tag +
        ']'
      )
    }),
  ].join(';')
  // One bounded audio-only decode. The three named EBU/true-peak meters
  // report their *input*. Their processed samples are sent only to a null sink.
  const proc = spawnSync(
    ff,
    [
      '-nostdin',
      '-hide_banner',
      '-v',
      'info',
      '-nostats',
      '-xerror',
      '-filter_complex_threads',
      '2',
      '-threads',
      '2',
      '-protocol_whitelist',
      'file',
      '-ss',
      String(seconds(from)),
      '-t',
      String(seconds(to - from)),
      '-i',
      file,
      '-filter_complex',
      filter,
      ...labels.flatMap((tag) => ['-map', '[' + tag + ']']),
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
  )
  if (proc.error) throw proc.error
  if (proc.status !== 0) throw new Error(proc.stderr.trim().split('\n').slice(-3).join(' '))
  const meters = {}
  for (const [, tag, body] of proc.stderr.matchAll(
    /\[loudnorm@(pre|insert|post)\s*@[^\]]+\]\s*(\{[^}]+\})/g,
  )) {
    const data = JSON.parse(body)
    meters[tag] = { lufs: finite(data.input_i), dBTP: finite(data.input_tp) }
  }
  if (!meters.insert) throw new Error('未取得替换段的响度和真峰值')
  const gaps = []
  let onset
  for (const [, type, raw] of proc.stderr.matchAll(/\bsilence_(start|end):\s*(-?[.\deE+-]+)/g)) {
    const timestamp = from + Math.round(Number(raw) * rate)
    if (type === 'start') onset = timestamp
    else if (onset !== undefined && timestamp >= onset) {
      gaps.push([onset, timestamp])
      onset = undefined
    }
  }
  const atCut = (at) => {
    const [a, b] = gaps.find(([a, b]) => a <= at && b >= at) ?? [at, at]
    return {
      start: seconds(a),
      end: seconds(b),
      gap: seconds(b - a),
      before: seconds(at - a),
      after: seconds(b - at),
    }
  }
  const longest = gaps.reduce((v, [a, b]) => (a > start && b < stop ? Math.max(v, b - a) : v), 0)
  return {
    pre: meters.pre ?? { lufs: null, dBTP: null },
    insert: meters.insert,
    post: meters.post ?? { lufs: null, dBTP: null },
    entry: atCut(start),
    exit: atCut(stop),
    longestInternalSilence: seconds(longest),
  }
}

export function audioCheck({ source, output, first, end, fps, ff }) {
  if (
    ![first, end].every(Number.isSafeInteger) ||
    first < 0 ||
    end <= first ||
    !Number.isFinite(fps) ||
    fps <= 0
  )
    throw new RangeError('需要有效的帧率和左闭右开帧区间')
  const start = Math.round((first * rate) / fps),
    stop = Math.round((end * rate) / fps)
  const issues = []
  const flag = (code, message, detail = {}) => issues.push({ code, message, ...detail })
  const report = { ok: false, issues, policy, source: null, output: null, delta: {} }
  for (const [name, file] of [
    ['source', source],
    ['output', output],
  ]) {
    try {
      report[name] = measure(file, start, stop, ff)
    } catch (e) {
      flag('AUDIO_DECODE', name === 'source' ? '原片声音无法测量' : '成片声音无法测量', {
        input: name,
        reason: e.message,
      })
      return report
    }
  }
  const { source: a, output: b, delta } = report
  delta.insertLU = difference(a.insert.lufs, b.insert.lufs)
  for (const [edge, label] of [
    ['entry', '切入'],
    ['exit', '切出'],
  ]) {
    delta[edge] = difference(a[edge].gap, b[edge].gap)
    const context = edge === 'entry' ? 'pre' : 'post'
    if (a[context].dBTP == null && (edge === 'entry' ? start === 0 : b.post.dBTP == null)) continue
    if (b[edge].before < policy.minSpeechMargin || b[edge].after < policy.minSpeechMargin)
      flag('AUDIO_CUT_RISK', label + '点两侧缺少足够静音，可能截断发音', { edge, measured: b[edge] })
    if (Math.abs(delta[edge]) > policy.maxGapChange)
      flag('AUDIO_GAP', label + '停顿与原片相差过大', {
        edge,
        actual: b[edge].gap,
        reference: a[edge].gap,
        change: delta[edge],
      })
    const diff = difference(a[context].lufs, b[context].lufs)
    if (a[context].lufs != null && (diff == null || Math.abs(diff) > policy.maxSurroundChangeLU))
      flag('AUDIO_CONTEXT', label + '处替换区以外的响度发生明显变化', { edge, changeLU: diff })
  }
  if (b.insert.lufs == null) flag('AUDIO_SILENT', '替换区没有可计量的人声响度，或音频短于计量窗口')
  else {
    if (delta.insertLU != null && Math.abs(delta.insertLU) > policy.maxLoudnessChangeLU)
      flag('AUDIO_LEVEL', '替换段和原段响度不匹配', { changeLU: delta.insertLU })
    for (const key of ['pre', 'post']) {
      const ref = difference(a[key].lufs, a.insert.lufs),
        diff = difference(b[key].lufs, b.insert.lufs)
      if (
        diff != null &&
        Math.abs(diff) > Math.max(policy.maxAdjacentLU, Math.abs(ref ?? 0) + policy.maxLoudnessChangeLU)
      )
        flag('AUDIO_ADJACENT', '替换段与邻句响度不匹配', { context: key, changeLU: diff })
    }
  }
  if (b.insert.dBTP != null && b.insert.dBTP > policy.maxTruePeakDBTP)
    flag('AUDIO_PEAK', '替换段真峰值余量不足', { dBTP: b.insert.dBTP })
  if (
    b.longestInternalSilence >
    Math.max(policy.internalFloor, a.longestInternalSilence + policy.maxExtraInternalGap)
  )
    flag('AUDIO_INTERNAL_GAP', '替换段内部出现新增长停顿', {
      actual: b.longestInternalSilence,
      reference: a.longestInternalSilence,
    })
  report.ok = !issues.length
  return report
}
