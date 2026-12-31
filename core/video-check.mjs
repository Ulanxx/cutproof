import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { paintCaptions } from './captions.mjs'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { ff, args, inp, canvas, media, read, parse } from './common.mjs'
const round = (x) => Math.round(x * 1e5) / 1e5
function issuesFor(issues, code, message, ns) {
  if (ns.length) issues.push({ code, message, count: ns.length, first: ns[0], last: ns.at(-1) })
}

// Both decoded streams are compared frame by frame. Mask only the subtitle band
// inside the cut. Do not mask the outside, including either adjacent frame.
function similarity({ source, output, insert, first, end, fps, total, height, body }, issues) {
  const tmp = mkdtempSync(join(tmpdir(), 'retake-ssim-'))
  try {
    const inside = 'trim=start_frame=' + first + ':end_frame=' + end + ',crop=iw:' + body + ':0:0'
    const outside = "select='lt(n," + first + ')+gte(n,' + end + ")'"
    const grid = ',settb=1/1000000,setpts=N*1000000/' + fps
    const graph = [
      '[0:v]split=3[video][a][b]',
      '[video]scale=64:36,format=gray[stamp]',
      '[a]' + inside + grid + '[comp]',
      '[2:v]crop=iw:' + body + ':0:0' + grid + '[target]',
      '[b]' + outside + grid + '[outside]',
      '[1:v]' + outside + grid + '[orig]',
      '[comp][target]ssim=stats_file=in.ssim:shortest=1,nullsink',
      '[outside][orig]ssim=stats_file=out.ssim:shortest=1,nullsink',
    ].join(';')
    const log = media(
      [
        ...inp(output),
        ...inp(source),
        ...inp(insert),
        '-filter_complex',
        graph,
        '-map',
        '[stamp]',
        '-vsync',
        '0',
        '-an',
        '-f',
        'framecrc',
        'pipe:1',
      ],
      { cwd: tmp },
    ).toString()
    const lines = log.split('\n').filter((l) => l.startsWith('0,'))
    const tb = log.match(/#tb 0: (\d+)\/(\d+)/)
    if (
      !tb ||
      Math.abs(tb[2] / tb[1] - fps) > 0.001 ||
      lines.length !== total ||
      lines.some((l, i) => Number(l.split(',')[2]) !== i)
    )
      issues.push({
        code: 'VIDEO_TIMING',
        message: '解码帧数、帧率或时间戳异常',
        actual: lines.length,
        expected: total,
      })
    function measure(inside) {
      const values = [...read(join(tmp, inside ? 'in.ssim' : 'out.ssim')).matchAll(/All:([.\d]+)/g)].map(
        (m) => +m[1],
      )
      const expected = inside ? end - first : total - (end - first)
      if (values.length !== expected)
        issues.push({ code: 'MISSING_FRAMES', message: '无法逐帧比对', expected, frames: values.length })
      const bad = []
      values.forEach((v, i) => {
        if (v < 0.98) bad.push(inside ? first + i : i < first ? i : i + end - first)
      })
      issuesFor(
        issues,
        inside ? 'INSERT_MISMATCH' : 'OUTSIDE_CHANGED',
        inside ? '替换画面与原素材不一致，可能回跳或错帧' : '替换区间外的画面发生变化',
        bad,
      )
      return {
        frames: values.length,
        belowThreshold: bad.length,
        mean: round(values.reduce((a, b) => a + b, 0) / values.length),
        min: round(Math.min(...values)),
        threshold: 0.98,
      }
    }
    return { decodedFrames: lines.length, inside: measure(true), outside: measure(false) }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export function inspectSrt({ srt, sourceSrt, narration, first, end, fps }, issues) {
  const list = parse(srt),
    src = parse(sourceSrt),
    a = first / fps,
    b = end / fps
  const near = list.filter((c) => c.end > a - 1 / fps && c.start < b + 1 / fps)
  const local = list.filter((c) => c.start >= a - 0.001 && c.end <= b + 0.001)
  const stale = near.filter((c) => c.end - c.start < Math.max(0.08, 1 / fps))
  if (stale.length)
    issues.push({ code: 'FLASH', message: '切点残留极短字幕', ids: stale.map((c) => c.id) })
  if (list.some((c, i) => c.end <= c.start || !c.text || (i && c.start < list[i - 1].end - 0.001)))
    issues.push({ code: 'OVERLAP', message: '字幕重叠、空白或倒序' })
  if (local.map((c) => c.text).join('') !== narration)
    issues.push({ code: 'CAPTION_COPY', message: '新字幕与指定旁白不一致' })
  if (local.some((c) => /[。！？][^。！？]{1,3}[，、,]$/.test(c.text)))
    issues.push({ code: 'ORPHAN', message: '下一句的短引导语被挂到上一句尾部' })
  const kept = (xs) =>
    xs
      .filter((c) => c.end < a - 1 / fps || c.start > b + 1 / fps)
      .map(({ start, end, text }) => [start, end, text])
  if (JSON.stringify(kept(src)) !== JSON.stringify(kept(list)))
    issues.push({ code: 'OLD_SRT_CHANGED', message: '其他章节的字幕或时码发生变化' })
  return { list, summary: { inside: local.length, count: list.length, flashes: stale.length } }
}

// A text mask from the shared caption renderer, not the SRT alone, is used to
// check actual visible glyphs, detecting stale/duplicated subtitles in the MP4.
async function burned(
  { output, width, height, first, end, fps, body, total, progress: expectedProgress },
  cues,
  issues,
) {
  const h = height - body,
    bytes = width * h * 3
  const can = canvas.createCanvas(width, h),
    ctx = can.getContext('2d')
  const process = spawn(
    ff,
    [
      ...args,
      ...inp(output),
      '-an',
      '-vf',
      'trim=start_frame=' + (first - 1) + ':end_frame=' + (end + 1) + ',crop=iw:' + h + ':0:' + body,
      '-vsync',
      '0',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const done = once(process, 'close')
  let err = '',
    frame = first - 1,
    at = 0,
    reference,
    prior
  process.stderr.on('data', (data) => {
    err += data.toString()
  })
  const buf = Buffer.alloc(bytes),
    bad = [],
    missing = [],
    line = [],
    missed = [],
    scores = [],
    highlight = new Set(),
    progress = []
  function examine(buf) {
    let run = 0
    for (let x = 0, k = bytes - 6 * width; x < width; x++, k += 3) {
      if (buf[k] > 165 && buf[k] > buf[k + 1] + 45 && buf[k + 2] < 170) run = x + 1
    }
    progress.push(run)
    if (frame < first || frame >= end) return
    if (Math.abs(run - (width * frame) / total) > Math.max(4, width * 0.006)) line.push(frame)
    const t = frame / fps
    const cue = cues.find((c) => c.start <= t + 0.0005 && c.end > t + 0.0005)
    if (!cue) {
      missing.push(frame)
      return
    }
    if (prior !== cue.text) {
      ctx.clearRect(0, 0, width, h)
      paintCaptions(ctx, 'focus', cue.text, width, h, 0)
      const rgba = can.data()
      reference = new Uint8Array(width * h)
      for (let j = 0; j < reference.length; j++)
        reference[j] = rgba[4 * j + 3] < 230 ? 2 : rgba[4 * j + 1] > 138 ? 1 : 0
      prior = cue.text
    }
    let on = 0,
      expected = 0,
      both = 0,
      gold = 0
    for (let j = 0, k = 0; j < width * (h - 8); j++, k += 3) {
      // Ignore image content outside the rendered caption plate.
      if (reference[j] === 2) continue
      const bit = buf[k + 1] > 135 && buf[k] > 155
      if (bit) {
        on++
        if (buf[k] - buf[k + 2] > 75) gold++
      }
      expected += reference[j]
      if (bit && reference[j]) both++
    }
    if (!on) missed.push(frame)
    if (gold > on * 0.15) highlight.add(cue.id)
    const score = (2 * both) / Math.max(1, on + expected)
    scores.push(score)
    if (score < 0.8) bad.push(frame)
  }
  for await (const packet of process.stdout) {
    let p = 0
    while (p < packet.length) {
      const n = Math.min(bytes - at, packet.length - p)
      packet.copy(buf, at, p, p + n)
      p += n
      at += n
      if (at === bytes) {
        examine(buf)
        frame++
        at = 0
      }
    }
  }
  if ((await done)[0] !== 0 || frame !== end + 1 || at) throw Error('字幕像素解码失败 ' + err)
  const allowance = Math.ceil(0.12 * fps)
  if (missing.length > allowance) issuesFor(issues, 'CAPTION_HOLES', '字幕存在未覆盖的空隙', missing)
  issuesFor(issues, 'ABSENT_CAPTION', '有字幕但画面中找不到文字', missed)
  if (bad.length)
    issuesFor(issues, 'CAPTION_MASK', '实际字形与源版式不符，可能叠字、位置跳变或残留旧字幕', bad)
  const enabled = Boolean(expectedProgress) && progress[0] > 0 && progress.at(-1) > 0
  if (enabled) issuesFor(issues, 'PROGRESS_LOST', '全片进度线缺失或跳动', line)
  const wanted = cues.filter((c) => c.start >= first / fps - 0.001 && c.end <= end / fps + 0.001).length
  if (highlight.size < wanted)
    issues.push({
      code: 'CAPTION_HIGHLIGHT',
      message: '未检测到每句的动态高亮',
      actual: highlight.size,
      expected: wanted,
    })
  return {
    checked: frame - first - 1,
    glyphF1: round(scores.reduce((x, y) => x + y, 0) / Math.max(1, scores.length)),
    lowOverlapFrames: bad.length,
    noCueFrames: missing.length,
    highlightedCues: highlight.size,
    progressExpected: enabled,
    progressMismatch: line.length,
  }
}

export async function videoCheck(input) {
  const opt = {
    ...input,
    body: input.narration ? Math.floor((input.height * 5) / 12) * 2 : input.height,
  }
  const issues = []
  if (!input.narration) {
    const picture = similarity(opt, issues)
    return { ok: !issues.length, issues, picture }
  }
  const { list, summary } = inspectSrt(opt, issues)
  const picture = similarity(opt, issues)
  const captions = await burned(opt, list, issues)
  return { ok: !issues.length, issues, picture, srt: summary, captions }
}
