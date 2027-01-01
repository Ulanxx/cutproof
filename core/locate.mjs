// Identify an existing shot from the picture alone. Frame intervals are [first, end).
import { spawnSync } from 'node:child_process'
import { closeSync, lstatSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { media } from './common.mjs'
import ffmpeg from '@ffmpeg-installer/ffmpeg'

const maxSeconds = 600
const maxFrames = maxSeconds * 60
const maxBytes = 256 * 1024 ** 2
const timeout = 120000
const timedOut = '分析超时，请缩短素材。'
const W = 160,
  H = 90,
  SIZE = W * H
const fail = (message, evidence = {}) => {
  throw Object.assign(Error(message), { code: 'AUTO_LOCATE_UNCERTAIN', evidence })
}
const round = (x) => Math.round(x * 1e5) / 1e5

function checkInput(file) {
  if (typeof file !== 'string' || !isAbsolute(file) || !/\.mp4$/i.test(file))
    fail('请选择本地 MP4 文件的绝对路径。')
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size < 16 || stat.size > maxBytes)
    fail('仅支持 256 MiB 以内的本地 MP4 常规文件。')
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(16)
    if (
      readSync(fd, header, 0, header.length, 0) !== header.length ||
      header.toString('latin1', 4, 8) !== 'ftyp' ||
      header.toString('latin1', 8, 12) === 'qt  '
    )
      fail('未识别到 MP4 文件头。')
  } finally {
    closeSync(fd)
  }
}

// Reuse a private temporary file for both streams. The largest raw cache is
// 36,001 * 160 * 90 bytes, and only 65 thumbnails need to be in memory at once.
function video(file, ff, cache, deadline, analyze) {
  const remaining = deadline - Date.now()
  if (remaining <= 0) fail(timedOut)
  const proc = spawnSync(
    ff,
    [
      '-nostdin',
      '-hide_banner',
      '-nostats',
      '-xerror',
      '-y',
      '-max_alloc',
      '134217728',
      '-filter_threads',
      '2',
      '-threads',
      '2',
      '-protocol_whitelist',
      'file',
      '-f',
      'mov',
      '-enable_drefs',
      '0',
      '-max_pixels',
      String(3840 * 2160),
      '-i',
      file,
      '-map',
      '0:V:0',
      '-map_metadata',
      '-1',
      '-an',
      '-sn',
      '-dn',
      '-vf',
      'showinfo,scale=' + W + ':' + H + ':flags=area,format=gray',
      '-t',
      String(maxSeconds + 1),
      '-frames:v',
      String(maxFrames + 1),
      '-vsync',
      '0',
      '-pix_fmt',
      'gray',
      '-threads',
      '1',
      '-f',
      'rawvideo',
      cache,
    ],
    { maxBuffer: 20 * 1024 * 1024, timeout: remaining, killSignal: 'SIGKILL' },
  )
  if (proc.error?.code === 'ETIMEDOUT') fail(timedOut)
  if (proc.status !== 0 || proc.error) fail('无法完整解码视频，请检查 MP4 格式或缩短素材。')

  const log = proc.stderr.toString()
  const duration = log.match(/^  Duration: (\d+):(\d+):([\d.]+),/m)
  if (
    !duration ||
    Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) > maxSeconds
  )
    fail('只支持可验证时长且不超过 10 分钟的视频。')

  // showinfo 在缩放前，宽高已包含播放器实际采用的旋转方向。
  const dim = log.match(/^\[Parsed_showinfo_\d+ @ [^\]]+\] n:\s*0 .*? s:(\d+)x(\d+) /m)
  const fmt = log.match(
    /^\[Parsed_showinfo_\d+ @ [^\]]+\] config in time_base:\s*(\d+)\/(\d+), frame_rate:\s*(\d+)\/(\d+)/m,
  )
  if (!dim || !fmt || +dim[1] * +dim[2] > 3840 * 2160) fail('无法核实视频的帧率或宽高。')
  const fps = +fmt[3] / +fmt[4],
    step = +fmt[2] / +fmt[1] / fps
  const n = statSync(cache).size / SIZE
  if (
    !Number.isInteger(n) ||
    n < 2 ||
    n > maxFrames ||
    n / fps > maxSeconds ||
    !Number.isFinite(step) ||
    step <= 0 ||
    !(fps >= 1 && fps <= 60)
  )
    fail('视频帧数或帧率超出分析范围，请缩短素材。')
  let i = 0,
    firstPts
  for (const m of log.matchAll(
    /^\[Parsed_showinfo_\d+ @ [^\]]+\] n:\s*(\d+) pts:\s*(-?\d+)\s+pts_time:/gm,
  )) {
    const pts = +m[2]
    if (!i) firstPts = pts
    if (i !== +m[1] || Math.abs(pts - firstPts - step * i) > Math.max(1, step * 0.02))
      fail('检测到非恒定帧率或时间戳缺口，无法可靠定位。')
    i++
  }
  if (i !== n || Math.abs(firstPts) > 1) fail('视频帧时序不完整，或首帧起点偏移。')

  const fd = openSync(cache, 'r')
  try {
    return analyze({ width: +dim[1], height: +dim[2], fps, n, fd })
  } finally {
    closeSync(fd)
  }
}

function frames(fd, start, count, data) {
  const size = count * SIZE
  for (let offset = 0; offset < size;) {
    const bytes = readSync(fd, data, offset, size - offset, start * SIZE + offset)
    if (!bytes) fail('视频帧不完整，无法可靠定位。')
    offset += bytes
  }
  return data
}

function cuts({ fd, n, fps }) {
  const delta = new Float64Array(n)
  const data = Buffer.allocUnsafe(SIZE * 65)
  for (let start = 0; start < n - 1; start += 64) {
    const count = Math.min(65, n - start)
    frames(fd, start, count, data)
    for (let f = 1; f < count; f++) {
      let d = 0
      for (let k = f * SIZE, last = k + SIZE; k < last; k++) d += Math.abs(data[k] - data[k - SIZE])
      delta[start + f] = d / SIZE
    }
  }
  const found = [0],
    radius = Math.max(2, Math.round(fps * 0.25))
  for (let k = 1; k < n; k++) {
    if (delta[k] < 8) continue
    const around = delta.slice(Math.max(1, k - radius), Math.min(n, k + radius + 1)).sort()
    if (delta[k] !== around.at(-1) || delta[k] < 4 * around[around.length >> 1]) continue
    if (found.length >= 720) fail('镜头切换过于密集，请缩短素材。')
    found.push(k)
  }
  found.push(n)
  return { found, delta }
}

// 每个镜头等距抽取 9 帧，取亮度中位数，只比较贯穿镜头的高对比度边缘。
function signature({ fd }, start, end) {
  const samples = Array.from({ length: 9 }, (_, i) =>
    frames(fd, start + Math.floor(((end - 1 - start) * i) / 8), 1, Buffer.allocUnsafe(SIZE)),
  )
  const mid = new Uint8Array(SIZE),
    stable = new Uint8Array(SIZE),
    s = new Uint8Array(samples.length)
  for (let k = 0; k < SIZE; k++) {
    for (let i = 0; i < samples.length; i++) s[i] = samples[i][k]
    s.sort()
    mid[k] = s[s.length >> 1]
    stable[k] = s.at(-1) - s[0] < 12 ? 1 : 0
  }
  return edgeMap(mid, stable)
}

function edgeMap(mid, stable) {
  const edges = []
  for (let y = 1; y < H - 1; y++)
    for (let x = 1; x < W - 1; x++) {
      const k = y * W + x
      if (stable[k] && Math.hypot(mid[k + 1] - mid[k - 1], mid[k + W] - mid[k - W]) > 24) edges.push(k)
    }
  return { mid, edges }
}

function compare(ref, scene) {
  const support = new Set(scene.edges)
  let hits = 0
  for (const k of ref.edges) {
    if (!support.has(k)) continue
    let sum = 0
    for (let y = -W; y <= W; y += W)
      for (let x = -1; x <= 1; x++) sum += Math.abs(ref.mid[k + x + y] - scene.mid[k + x + y])
    if (sum < 9 * 5) hits++
  }
  return { matched: hits, score: round(hits / ref.edges.length) }
}

// Decode and validate a single local stream without requiring a second video.
export function scan(file, analyze, ff = ffmpeg.path) {
  checkInput(file)
  const dir = mkdtempSync(join(tmpdir(), 'scene-match-'))
  try {
    return video(file, ff, join(dir, 'frames.gray'), Date.now() + timeout, analyze)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function dimensions({ width, height, fps, n }) {
  return { width, height, fps, total: n }
}

function still(file) {
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.size > 16 * 1024 ** 2 || !/\.(png|jpe?g)$/i.test(file))
    throw Error('Expected a local PNG or JPEG up to 16 MiB.')
  const mid = media([
    '-protocol_whitelist',
    'file',
    '-f',
    'image2',
    '-pattern_type',
    'none',
    '-max_pixels',
    String(3840 * 2160),
    '-i',
    file,
    '-vf',
    'scale=160:90:flags=area,format=gray',
    '-frames:v',
    '1',
    '-f',
    'rawvideo',
    'pipe:1',
  ])
  if (mid.length !== SIZE) fail('无法解码参考图。')
  return edgeMap(mid, new Uint8Array(SIZE).fill(1))
}

export function locate({ source, insert, reference: image, ff = ffmpeg.path } = {}) {
  checkInput(source)
  const replacement = image
    ? { reference: still(image) }
    : scan(
        insert,
        (clip) => ({
          fps: clip.fps,
          width: clip.width,
          height: clip.height,
          count: clip.n,
          reference: signature(clip, 0, clip.n),
        }),
        ff,
      )
  const { reference, count } = replacement
  if (reference.edges.length < 50) fail('插片缺少足够的稳定图案，请手动选择镜头。')
  return scan(
    source,
    (src) => {
      const deadline = Date.now() + timeout
      const { fps, width, height, n: total } = src
      if (
        !image &&
        (Math.abs(fps - replacement.fps) > 1e-5 ||
          width * replacement.height !== height * replacement.width)
      )
        fail('原片和插片的帧率或宽高比不一致。')
      const { found, delta } = cuts(src)
      const scenes = found.slice(1).map((end, i) => {
        if (Date.now() > deadline) fail(timedOut)
        const first = found[i]
        return {
          first,
          end,
          frames: end - first,
          entry: first ? round(delta[first]) : null,
          exit: end === total ? null : round(delta[end]),
          ...compare(reference, signature(src, first, end)),
        }
      })
      const candidates = scenes
        .filter((s) => image || s.frames === count)
        .sort((a, b) => b.score - a.score)
      const evidence = {
        method: image
          ? 'still / hard cuts / stationary edges'
          : 'CFR / adjacent visual cuts / equal duration / stationary edge patch match',
        decoded: { source: total, insert: count },
        thumbnail: [W, H],
        sampleFramesPerShot: 9,
        referenceEdges: reference.edges.length,
        scenes,
        candidates,
        thresholds: { minimumMatches: 30, minimumScore: 0.1, minimumMargin: 0.035 },
      }
      if (!candidates.length) fail('没有与插片等长的完整镜头。', evidence)
      const [best, other] = candidates
      const { minimumMatches, minimumScore, minimumMargin } = evidence.thresholds
      const margin = other ? round(best.score - other.score) : null
      evidence.margin = margin
      if (best.matched < minimumMatches || best.score < minimumScore)
        fail('镜头与参考素材的稳定图案不吻合。', evidence)
      if (other && margin < minimumMargin) fail('多个候选镜头无法可靠区分，暂不自动替换。', evidence)
      if (scenes.some((s) => s.score > best.score + minimumMargin))
        fail('最相似的镜头与插片时长不吻合。', evidence)
      return {
        first: best.first,
        end: best.end,
        count: best.frames,
        fps,
        total,
        width,
        height,
        evidence,
      }
    },
    ff,
  )
}
