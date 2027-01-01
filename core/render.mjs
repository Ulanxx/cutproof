// 本机按原片的帧网格替换半开区间 [start, end)。绝不写回输入或覆盖旧版本。
import { execFile } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { paintCaptions } from './captions.mjs'
import { chmod, link, lstat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { createCanvas } from '@napi-rs/canvas'

const run = promisify(execFile)
const maxFile = 256 * 1024 * 1024
const pixels = 3840 * 2160
const sampleRate = 48000
const requireThat = (ok, message) => {
  if (!ok) throw Object.assign(new Error(message), { status: 400 })
}

async function localFile(path) {
  requireThat(typeof path === 'string' && isAbsolute(path), '请选择本机文件')
  const stat = await lstat(path).catch(() => null)
  requireThat(stat?.isFile() && stat.size > 0 && stat.size <= maxFile, '请选择 256 MB 以内的本地素材')
}

// 禁止根据内容猜测播放列表、读取 MOV 引用的外部轨道或请求网络地址。
function input(path, type = 'mov') {
  return [
    '-protocol_whitelist',
    'file',
    '-threads',
    '2',
    '-f',
    type,
    ...(type === 'mov' ? ['-enable_drefs', '0', '-max_pixels', String(pixels)] : []),
    '-i',
    path,
  ]
}
async function transcode(args, timeout, message, binary = false) {
  try {
    const { stdout, stderr } = await run(
      ffmpeg.path,
      [
        '-nostdin',
        '-hide_banner',
        '-nostats',
        '-n',
        '-xerror',
        '-max_alloc',
        '134217728',
        '-filter_threads',
        '2',
        '-filter_complex_threads',
        '2',
        ...args,
      ],
      {
        maxBuffer: 2 * 1024 * 1024,
        timeout,
        killSignal: 'SIGKILL',
        encoding: binary ? 'buffer' : 'utf8',
      },
    )
    return binary ? stdout : stderr
  } catch (e) {
    if (e.killed) throw Object.assign(new Error('处理视频超时，请缩短素材后重试'), { status: 503 })
    requireThat(false, message)
  }
}

async function inspect(path) {
  await localFile(path)
  // 解一帧以识别实际方向、分辨率及时间基。清除输出元数据，避免误读文件注释。
  const log = await transcode(
    [
      ...input(path),
      '-map',
      '0:V:0',
      '-map_metadata',
      '-1',
      '-an',
      '-frames:v',
      '1',
      '-vf',
      'showinfo',
      '-f',
      'null',
      '-',
    ],
    20000,
    '无法解码这份 MP4，请检查素材是否损坏或分辨率过大',
  )
  const raw = log.split('Stream mapping:')[0]
  const clock = raw.match(/^  Duration: (\d+):(\d+):([\d.]+)/m)
  const size = log.match(/^\[Parsed_showinfo_\d+ @ [^\]]+\] n:\s+0 .*? s:(\d+)x(\d+) /m)
  const rate = log.match(/^\[Parsed_showinfo_\d+ @ [^\]]+\] config in .*?frame_rate: (\d+)\/(\d+)/m)
  const audio = raw.match(/^  Stream #0:\d+[^\n]*?: Audio: ([^\n]+)/m)?.[1]
  const duration = clock ? +clock[1] * 3600 + +clock[2] * 60 + +clock[3] : 0
  const width = Number(size?.[1]),
    height = Number(size?.[2])
  const fps = Number(rate?.[1]) / Number(rate?.[2])
  requireThat(duration > 0 && duration <= 600, '仅支持 10 分钟以内的 MP4')
  requireThat(fps >= 1 && fps <= 60, '仅支持每秒 1 至 60 帧的视频')
  requireThat(
    width >= 64 &&
      height >= 64 &&
      width <= 4096 &&
      height <= 4096 &&
      width * height <= pixels &&
      !(width % 2 || height % 2),
    '视频宽高须为偶数，且分辨率不超过 4K',
  )
  const copySafe = /^  Stream #0:\d+[^\n]*?: Video: h264\b[^\n]*? yuv420p\b/m.test(raw)
  return {
    copySafe,
    info: { width, height, fps, duration, hasAudio: !!audio },
    rate: rate[1] + '/' + rate[2],
    audio,
  }
}

export async function probeRetake(path) {
  return (await inspect(path)).info
}

function parseSrt(value) {
  if (!value.trim()) return []
  const ms = (s) => {
    const m = s.match(/^(\d{2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/)
    requireThat(m, '原片字幕时间格式有误')
    return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4]
  }
  return value
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((block) => {
      const [id, range, ...lines] = block.split(/\r?\n/)
      const [a, b] = (range || '').split(/\s+-->\s+/)
      requireThat(/^\d+$/.test(id) && a && b && lines.length, '原片字幕格式有误，请使用 SRT 文件')
      const start = ms(a),
        end = ms(b)
      requireThat(end > start, '原字幕的结束时间须晚于开始时间')
      return { start, end, text: lines.join('\n') }
    })
}

// 仅在新字幕存在时替换相交部分，跨越切点的旧字幕在另一侧仍保留。
function patchedSrt(srt, start, end, cues, fps) {
  if (!cues.length) return srt
  const a = Math.round(start * 1000),
    b = Math.round(end * 1000)
  const stamp = (ms) => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
  const out = []
  // 原字幕按毫秒精确到发音点，画面按最近帧切。吸收一帧以内的差异，避免残留闪字。
  const epsilon = Math.ceil(1000 / fps)
  for (const cue of parseSrt(srt)) {
    if (cue.end <= a || cue.start >= b) out.push(cue)
    else {
      if (cue.start < a - epsilon) out.push({ ...cue, end: a })
      if (cue.end > b + epsilon) out.push({ ...cue, start: b })
    }
  }
  for (const c of cues)
    out.push({
      start: a + Math.round(c.start * 1000),
      end: Math.min(b, a + Math.round(c.end * 1000)),
      text: c.text,
    })
  return out
    .sort((x, y) => x.start - y.start)
    .map((c, i) => i + 1 + '\n' + stamp(c.start) + ' --> ' + stamp(c.end) + '\n' + c.text + '\n')
    .join('\n')
}

function normalizeCues(cues, duration, fps) {
  requireThat(Array.isArray(cues) && cues.length <= 256, '每段最多 256 条字幕')
  let last = 0
  return cues.map((c) => {
    requireThat(
      c &&
        typeof c.text === 'string' &&
        c.text.trim() &&
        c.text.length <= 300 &&
        Number.isFinite(c.start) &&
        Number.isFinite(c.end) &&
        c.start >= last - 0.00001 &&
        c.start >= 0 &&
        c.end <= duration + 1 / fps + 0.001 &&
        Math.min(c.end, duration) - c.start >= 0.001,
      '请检查字幕内容、时间与重拍区间是否一致',
    )
    last = c.end
    return { start: c.start, end: Math.min(c.end, duration), text: c.text.trim().replace(/\s+/g, ' ') }
  })
}

// 一条字幕只绘制一张 PNG。ffconcat 仅使用本进程在私有目录生成的序号，
// 字幕文字只交给 Canvas，不暴露给 shell、滤镜表达式或 concat 文件名。
async function captionTrack(dir, info, cues, coverOld) {
  const { width: w, height: h } = info
  const band = 2 * Math.ceil(h * (w < h ? 0.16 : 0.12))
  const canvas = createCanvas(w, band),
    ctx = canvas.getContext('2d')
  const font = '"PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif'
  const maxWidth = w * 0.88
  const lines = ['ffconcat version 1.0']
  let count = 0,
    cursor = 0
  const file = async (text, until) => {
    if (until <= cursor) return
    ctx.clearRect(0, 0, w, band)
    if (coverOld) {
      ctx.fillStyle = '#0e1823'
      ctx.fillRect(0, 0, w, band)
    }
    if (text) {
      let rows,
        size = Math.round(Math.min(h * 0.053, w * 0.052))
      for (; size >= 3; size--) {
        ctx.font = '700 ' + size + 'px ' + font
        rows = []
        let line = ''
        for (const token of text.match(/[a-zA-Z0-9_.-]+\s*|./gu) || []) {
          if (line && ctx.measureText(line + token).width > maxWidth) {
            rows.push(line.trim())
            line = ''
          }
          line += token
        }
        if (line.trim()) rows.push(line.trim())
        if (rows.length <= 2 && rows.every((r) => ctx.measureText(r).width <= maxWidth)) break
      }
      requireThat(size >= 3 && rows.length <= 2, '字幕过长，请断句后再合成')
      const cy = band / 2
      const boxWidth = Math.min(
        w * 0.96,
        Math.max(...rows.map((line) => ctx.measureText(line).width)) + size * 1.25,
      )
      const boxHeight = size * (1.32 * rows.length + 0.62)
      ctx.fillStyle = '#102523'
      ctx.beginPath()
      ctx.roundRect((w - boxWidth) / 2, cy - boxHeight / 2, boxWidth, boxHeight, size * 0.48)
      ctx.fill()
      ctx.textBaseline = 'middle'
      ctx.textAlign = 'center'
      ctx.fillStyle = '#fcf5e2'
      rows.forEach((row, i) =>
        ctx.fillText(row, w / 2, cy + (i - (rows.length - 1) / 2) * size * 1.32, maxWidth),
      )
    }
    const name = 'cc' + count++ + '.png'
    await writeFile(join(dir, name), canvas.toBuffer('image/png'))
    lines.push('file ' + name, 'duration ' + (until - cursor).toFixed(6))
    cursor = until
  }
  for (const c of cues) {
    await file('', c.start)
    await file(c.text, c.end)
  }
  await file('', cursor + 1)
  const path = join(dir, 'cue.ffconcat')
  await writeFile(path, lines.join('\n') + '\n')
  return path
}

// focus 字幕沿用 共用字幕绘制函数，保留整个片段的帧率。
// 逐帧只写底栏 PNG 码流，不把整片或原始 RGBA 帧装进内存。
function focusPainter({ width: w, height: h, fps }, cues, coverOld) {
  const tall = w < h
  const width = Math.min(w, tall ? 720 : 1280)
  const height = Math.round((h * width) / w)
  const band = 2 * Math.ceil(Math.min(height * (tall ? 0.32 : 0.24), tall ? 440 : 210) / 2)
  const canvas = createCanvas(width, band),
    ctx = canvas.getContext('2d')
  return {
    band,
    canvas,
    draw(frame) {
      const time = frame / fps
      const cue = cues.find((c) => c.start <= time && time < c.end)
      ctx.clearRect(0, 0, width, band)
      if (coverOld) {
        ctx.fillStyle = '#0e1823'
        ctx.fillRect(0, 0, width, band)
      }
      if (!cue) return false
      ctx.save()
      // 原生布局采用横版 1280 或竖版 720 的坐标系。缩放时字幕仍锚定底部。
      const scale = Math.min(width / (tall ? 720 : 1280), band / (tall ? 330 : 140))
      const logicalWidth = tall ? 720 : 1280
      ctx.translate((width - logicalWidth * scale) / 2, band)
      ctx.scale(scale, scale)
      ctx.translate(0, tall ? -1280 : -720)
      ctx.lineCap = ctx.lineJoin = 'round'
      paintCaptions(
        ctx,
        'focus',
        cue.text,
        logicalWidth,
        tall ? 1280 : 720,
        (time - cue.start) / (cue.end - cue.start),
      )
      ctx.restore()
      return true
    },
  }
}

async function writeFocusTrack(dir, painter, frames) {
  const path = join(dir, 'focus.pngs')
  let bytes = 0
  async function* images() {
    for (let i = 0; i < frames; i++) {
      painter.draw(i)
      const png = await painter.canvas.encode('png')
      bytes += png.byteLength
      requireThat(bytes <= maxFile, '字幕素材过大，请缩短重拍区间')
      yield png
    }
  }
  await pipeline(images(), createWriteStream(path, { flags: 'wx', mode: 0o600 }))
  return path
}

function fit(w, h) {
  return `scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1`
}

const focusPoints = {
  center: [0.5, 0.5],
  top: [0.5, 0],
  bottom: [0.5, 1],
  left: [0, 0.5],
  right: [1, 0.5],
}
function zoomFilter({ width: w, height: h }, zoom, focus) {
  const [x, y] = focusPoints[focus]
  const cw = 2 * Math.floor(w / zoom / 2),
    ch = 2 * Math.floor(h / zoom / 2)
  const left = Math.floor((w - cw) * x),
    top = Math.floor((h - ch) * y)
  return `crop=${cw}:${ch}:${left}:${top},scale=${w}:${h}`
}

// 只在选区附近解码并降采样。以全片 PTS 取帧，独立于合成时 overlay 的时间偏移。
// 最后四行单独缩放原进度线，避免细线被整图缩略时抹掉。
const gridW = 192,
  gridH = 108,
  rgb = 3
async function samples(file, points, { fps, rate, line, insert, transform }) {
  if (!points.length) return new Map()
  const start = Math.max(0, (points[0] - 3) / fps)
  const clock = insert
    ? 'setpts=PTS-STARTPTS,fps=' + rate + ',tpad=stop_mode=clone:stop=' + (points.at(-1) + 1)
    : 'fps=' + rate
  const pick = "select='" + points.map((n) => 'eq(pts,' + n + ')').join('+') + "'"
  const body = `scale=${gridW}:${gridH}:flags=area`
  const vf = [
    clock,
    pick,
    transform,
    line
      ? `split=2[p][q];[p]${body}[b];[q]crop=iw:${line}:0:ih-${line},scale=${gridW}:4:flags=area[l];[b][l]vstack`
      : body,
    'format=rgb24',
  ]
    .filter(Boolean)
    .join(',')
  const data = await transcode(
    [
      '-v',
      'error',
      ...(insert ? [] : ['-copyts', '-start_at_zero', '-ss', String(start)]),
      ...input(file),
      '-map',
      '0:V:0',
      '-an',
      '-vf',
      vf,
      '-frames:v',
      String(points.length),
      '-vsync',
      '0',
      '-f',
      'rawvideo',
      '-',
    ],
    90000,
    '无法解码重拍结果的核对帧，请检查片源',
    true,
  )
  const bytes = gridW * (gridH + (line ? 4 : 0)) * rgb
  requireThat(data.length === points.length * bytes, '重拍区间存在缺帧，已保留原版')
  return new Map(points.map((n, i) => [n, data.subarray(i * bytes, (i + 1) * bytes)]))
}

function errorBetween(actual, expected, startRow, endRow) {
  const from = startRow * gridW * rgb,
    to = endRow * gridW * rgb
  let sum = 0,
    squares = 0
  for (let k = from; k < to; k++) {
    const delta = actual[k] - expected[k]
    sum += Math.abs(delta)
    squares += delta * delta
  }
  return { mae: +(sum / (to - from)).toFixed(3), rms: +Math.sqrt(squares / (to - from)).toFixed(3) }
}

// 按字幕生成时的帧号重绘字形，比较新成片相同位置的文字颜色。
// 只核对不透明的字形内部，跳过边缘抗锯齿与透明背景。
function checkCaption(painter, at, actual, info) {
  if (!painter.draw(at)) return
  const { width: w, height: h } = painter.canvas
  const pixels = painter.canvas.getContext('2d').getImageData(0, 0, w, h).data
  const rows = ((h * info.width) / w / info.height) * gridH
  let sum = 0,
    count = 0
  for (let row = Math.ceil(gridH - rows); row < gridH; row++) {
    const top = Math.round(((row - gridH + rows) * h) / rows),
      bottom = Math.round(((row + 1 - gridH + rows) * h) / rows)
    for (let col = 0; col < gridW; col++) {
      const left = Math.round((col * w) / gridW),
        right = Math.round(((col + 1) * w) / gridW)
      let luminance = 0,
        alpha = 0
      const area = (right - left) * (bottom - top)
      for (let y = top; y < bottom; y++)
        for (let x = left; x < right; x++) {
          const off = (y * w + x) * 4
          luminance += (pixels[off] + 2 * pixels[off + 1] + pixels[off + 2]) / 4
          alpha += pixels[off + 3]
        }
      if (!area || alpha < area * 225 || luminance < area * 115) continue
      const offset = (row * gridW + col) * rgb
      const observed = (actual[offset] + 2 * actual[offset + 1] + actual[offset + 2]) / 4
      sum += Math.abs(luminance / area - observed)
      count++
    }
  }
  if (!count) return
  return +(sum / count).toFixed(2)
}

async function verifyFrames({
  output,
  source,
  insert,
  info,
  rate,
  first,
  stop,
  zoom,
  focus,
  progressHeight,
  painter,
  captions,
  burn,
}) {
  const { width: w, height: h, fps, duration } = info
  const count = stop - first,
    total = Math.round(duration * fps)
  const indices = new Set([
    0,
    1,
    Math.floor(count / 4),
    Math.floor(count / 2),
    Math.floor((3 * count) / 4),
    count - 2,
    count - 1,
  ])
  if (painter)
    for (const i of [0, Math.floor(captions.length / 2), captions.length - 1]) {
      const c = captions[i]
      indices.add(Math.floor(((c.start + c.end) * fps) / 2))
    }
  const selected = [...indices].filter((n) => n >= 0 && n < count).sort((a, b) => a - b)
  const points = [first - 1, ...selected.map((n) => n + first), stop].filter((n) => n >= 0 && n < total)
  const options = { fps, rate, line: progressHeight }
  const actual = await samples(output, points, options)
  const original = await samples(source, points, options)
  const transform = [insert ? fit(w, h) : null, zoom > 1 ? zoomFilter(info, zoom, focus) : null]
    .filter(Boolean)
    .join(',')
  const replacement =
    insert || zoom > 1
      ? await samples(
          insert || source,
          selected.map((n) => (insert ? n : first + n)),
          { rate, fps, insert: !!insert, transform },
        )
      : original
  const checked = []
  for (const frame of points) {
    const inside = frame >= first && frame < stop
    const got = actual.get(frame)
    const ref = inside ? replacement.get(insert ? frame - first : frame) : original.get(frame)
    const rows =
      inside && burn ? Math.floor(gridH * (w < h ? 0.66 : 0.74)) : gridH - (progressHeight ? 2 : 0)
    const diff = errorBetween(got, ref, 0, rows)
    const sample = { frame, reference: inside && insert ? 'insert' : 'source', ...diff }
    requireThat(
      diff.mae <= 5 && diff.rms <= 12,
      `第 ${frame + 1} 帧与参考画面不符，可能发生漏帧或回跳，未采用新版`,
    )
    if (inside && progressHeight) {
      const line = errorBetween(got, original.get(frame), gridH, gridH + 4)
      sample.progressMae = line.mae
      requireThat(line.mae <= 15, '进度条与原片进度不一致，请检查画面衔接')
    }
    if (inside && painter) {
      const caption = checkCaption(painter, frame - first, got, info)
      if (caption !== undefined) {
        sample.captionMae = caption
        requireThat(caption <= 52, `第 ${frame + 1} 帧字幕与新旁白不匹配，未采用新版`)
      }
    }
    checked.push(sample)
  }
  return { ok: true, firstFrame: first, endFrameExclusive: stop, samples: checked }
}

export async function renderRetake(options) {
  try {
    return await splice(options)
  } catch (cause) {
    if (cause.status) throw cause
    throw Object.assign(new Error('重拍临时文件处理失败，请检查磁盘与读写权限', { cause }), {
      status: 500,
    })
  }
}

async function splice({
  source,
  insert,
  voice,
  sourceSrt = '',
  start,
  end,
  cues,
  output,
  visual,
  burn = false,
  style = 'plain',
  progress = false,
}) {
  const zoom = visual?.zoom ?? 1,
    focus = visual?.focus ?? 'center'
  requireThat(
    Number.isFinite(zoom) &&
      zoom >= 1 &&
      zoom <= 2 &&
      typeof focus === 'string' &&
      Object.hasOwn(focusPoints, focus),
    '缩放比例或位置不正确',
  )
  requireThat(
    typeof output === 'string' && isAbsolute(output) && /\.mp4$/i.test(output),
    '需要新的本地 MP4 输出文件',
  )
  requireThat(
    !(await lstat(output).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })),
    '不能覆盖已有文件',
  )
  requireThat(typeof sourceSrt === 'string' && sourceSrt.length <= 1000000, '原片字幕无效')
  const { info, rate, audio, copySafe } = await inspect(source)
  const { width: w, height: h, duration, fps } = info
  requireThat(
    Number.isFinite(start) &&
      Number.isFinite(end) &&
      start >= 0 &&
      end > start &&
      end <= duration + Math.max(0.01, 0.5 / fps),
    '请在原片内选择有效区间',
  )
  const first = Math.round(start * fps),
    stop = Math.min(Math.round(end * fps), Math.round(duration * fps))
  requireThat(stop > first, '区间不足一帧')
  start = first / fps
  end = stop / fps
  const captions = normalizeCues(cues ?? [], end - start, fps)
  const srt = patchedSrt(sourceSrt, start, end, captions, fps)
  const dir = await mkdtemp(join(dirname(output), '.splice-'))
  try {
    const tmp = join(dir, 'result.mp4')
    const args = ['-v', 'error', ...input(source)]
    const videoOut = [
      '-c:v',
      'libx264',
      '-threads',
      '3',
      '-preset',
      'veryfast',
      '-crf',
      '15',
      '-pix_fmt',
      'yuv420p',
    ]
    const filters = []
    let stream = 1,
      base = 'base'
    // FFmpeg 4.4 的 overlay 在双输入中不能依赖 n 表示原片帧号。
    // 用相邻帧间的中点做门限，保留 start 帧并排除 end 帧。
    const passthrough = copySafe && !insert && zoom === 1 && !(burn && captions.length)
    const enable = "enable='gte(t," + (first - 0.5) / fps + ')*lt(t,' + (stop - 0.5) / fps + ")'"
    const progressHeight =
      progress && !passthrough ? 2 * Math.max(1, Math.round(Math.min(w, h) / 240)) : 0
    if (!passthrough) {
      const video = '[0:V:0]fps=' + rate + ',setsar=1,format=yuv420p'
      if (progressHeight) {
        filters.push(
          video + ',split=2[base][bar]',
          '[bar]crop=iw:' + progressHeight + ':0:ih-' + progressHeight + '[line]',
        )
      } else filters.push(video + '[base]')
    }
    let painter
    if (insert || zoom > 1) {
      let overlay
      if (insert) {
        await probeRetake(insert)
        args.push(...input(insert))
        overlay =
          `[${stream++}:V:0]setpts=PTS-STARTPTS,fps=${rate},trim=end_frame=${stop - first}` +
          ',' +
          fit(w, h) +
          ',setpts=PTS+' +
          first
      } else {
        filters.push('[base]split=2[whole][region]')
        base = 'whole'
        overlay = '[region]null'
      }
      if (zoom > 1) overlay += ',' + zoomFilter(info, zoom, focus)
      filters.push(
        overlay + '[clip]',
        '[' + base + '][clip]overlay=eof_action=repeat:' + enable + '[picture]',
      )
      base = 'picture'
    }
    if (burn && captions.length) {
      if (style === 'focus') {
        painter = focusPainter(info, captions, !insert)
        const track = await writeFocusTrack(dir, painter, stop - first)
        const band = 2 * Math.round((painter.band * w) / painter.canvas.width / 2)
        args.push(
          '-protocol_whitelist',
          'file',
          '-threads',
          '1',
          '-f',
          'image2pipe',
          '-framerate',
          rate,
          '-vcodec',
          'png',
          '-i',
          track,
        )
        filters.push(
          '[' +
            stream++ +
            ':v:0]scale=' +
            w +
            ':' +
            band +
            ',format=rgba,setpts=PTS+' +
            first +
            '[caption]',
        )
      } else {
        const track = await captionTrack(dir, info, captions, !insert)
        args.push(
          '-protocol_whitelist',
          'file',
          '-threads',
          '1',
          '-f',
          'concat',
          '-safe',
          '1',
          '-i',
          track,
        )
        filters.push('[' + stream++ + ':v:0]settb=1/1000,setpts=PTS+' + start + '/TB[caption]')
      }
      filters.push('[' + base + '][caption]overlay=y=H-h:' + enable + '[burned]')
      base = 'burned'
    }
    if (progressHeight) {
      // 只透传原始进度线。位置、颜色和动画沿用全片时钟，不以新镜头的起点重置。
      filters.push('[' + base + '][line]overlay=y=H-h:' + enable + '[withline]')
      base = 'withline'
    }
    const mapping = passthrough
      ? ['-map', '0:V:0', '-c:v', 'copy']
      : ['-map', '[' + base + ']', ...videoOut]
    if (voice) {
      await localFile(voice)
      args.push(...input(voice, 'wav'))
      mixVoice({ audio, start, end, duration, stream, filters, mapping })
    } else if (audio) {
      mapping.push('-map', '0:a:0', '-c:a', audio.startsWith('aac ') ? 'copy' : 'aac')
    }
    await transcode(
      [
        ...args,
        ...(filters.length ? ['-filter_complex', filters.join(';')] : []),
        ...mapping,
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-movflags',
        '+faststart',
        '-t',
        String(duration),
        '-fs',
        String(maxFile),
        tmp,
      ],
      300000,
      '局部重拍失败，请检查素材、配音和磁盘空间',
    )
    const out = await probeRetake(tmp)
    requireThat(
      out.width === w &&
        out.height === h &&
        out.hasAudio === Boolean(audio || voice) &&
        Math.abs(out.duration - duration) < Math.max(1 / fps, 0.05),
      '合成后时长或音画异常，已保留原片',
    )
    const verification = await verifyFrames({
      output: tmp,
      source,
      insert,
      info,
      rate,
      first,
      stop,
      zoom,
      focus,
      progressHeight,
      painter,
      captions,
      burn: burn && captions.length,
    })
    await chmod(tmp, 0o600)
    await link(tmp, output)
    return { srt, start, end, info: out, verification }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Share the exact sample offsets, channel layout and AAC settings with preflight.
function mixVoice({ audio, start, end, duration, stream, filters, mapping }) {
  const i = Math.round(start * sampleRate),
    j = Math.round(end * sampleRate)
  const layout = audio && !audio.includes('mono') ? 'stereo' : 'mono'
  const pcm =
    'aresample=' + sampleRate + ':first_pts=0,aformat=sample_fmts=fltp:channel_layouts=' + layout
  const original = audio ? '[0:a:0]' + pcm + ',apad' : 'anullsrc=r=' + sampleRate + ':cl=' + layout
  // 按样本静音和延迟，避免音频包边界处残留原旁白。
  filters.push(
    `${original},atrim=end_sample=${Math.round(duration * sampleRate)},aeval='if(between(n,${i},${j - 1}),0,val(ch))':c=same[bed]`,
    `[${stream}:a:0]${pcm},atrim=end_sample=${j - i},adelay=${i}S:all=1[dub]`,
    '[bed][dub]amix=inputs=2:duration=first:normalize=0[sound]',
  )
  mapping.push('-map', '[sound]', '-c:a', 'aac', '-b:a', '192k')
}
export async function previewAudio({ source, voice, start, end, output }) {
  const { audio, info } = await inspect(source)
  requireThat(audio, 'Original voice track required.')
  const filters = [],
    mapping = []
  mixVoice({ audio, start, end, duration: info.duration, stream: 1, filters, mapping })
  await transcode(
    [
      ...input(source),
      ...input(voice, 'wav'),
      '-filter_complex',
      filters.join(';'),
      ...mapping,
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      '-t',
      String(info.duration),
      output,
    ],
    120000,
    '无法预检音轨，请检查原片和 WAV',
  )
}
