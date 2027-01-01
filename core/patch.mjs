import { lstat, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { ff, inp, hash, media } from './common.mjs'
import { scan, dimensions, locate } from './locate.mjs'
import { renderScene, captions } from './replace.mjs'
import { audioCheck } from './audio-check.mjs'
import { videoCheck } from './video-check.mjs'
import { preflight, voiceBudget } from './voice-budget.mjs'
import { probeRetake } from './render.mjs'

const digest = z.string().regex(/^[a-f0-9]{64}$/)
const frame = z.int().min(0).max(36000)
const shape = z.strictObject({
  first: frame,
  end: frame,
  count: frame,
  total: frame,
  fps: z.number().min(1).max(60),
  width: z.int().positive(),
  height: z.int().positive(),
})
const contract = z.strictObject({
  version: z.literal(1),
  sourceSha256: digest,
  reason: z.string().max(1000),
  duration: z.literal('preserve'),
  audio: z.enum(['preserve', 'voice']),
  method: z.enum(['frames', 'reference', 'insert']),
  scene: shape,
  insertSha256: digest.nullable(),
})
const receipt = z.strictObject({
  version: z.literal(1),
  planSha256: digest,
  insertSha256: digest,
  videoSha256: digest,
  originalSrtSha256: digest.nullable(),
  srtSha256: digest.nullable(),
  narration: z.string().max(16000),
  progress: z.boolean(),
})
function check(ok, message) {
  if (!ok) throw Error(message)
}
async function json(file, schema) {
  const stat = await lstat(file)
  check(stat.isFile() && stat.size <= 128 * 1024, 'Invalid patch file.')
  return schema.parse(JSON.parse(await readFile(file, 'utf8')))
}
const save = (file, data) =>
  writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const optionalHash = (file) => (file ? hash(file) : null)
function validate(p) {
  const { first, end, total, count, width, height } = p.scene
  check(
    first < end && end <= total && count === end - first && count < total,
    'Invalid patch frame interval.',
  )
  check(
    p.audio !== 'voice' || (first > 0 && end < total && width === 1280 && height === 720),
    'Narration requires 1280x720 video and context on both sides.',
  )
  check((p.method === 'insert') === !!p.insertSha256, 'Invalid insert binding.')
  return p
}
function still(source, n) {
  return media([
    ...inp(source),
    '-vf',
    `select=eq(n\\,${n}),scale=480:-2`,
    '-frames:v',
    '1',
    '-c:v',
    'png',
    '-f',
    'image2pipe',
    'pipe:1',
  ])
}
function target({ source, reference, insert, method, first, end }) {
  if (method === 'frames') return { ...scan(source, dimensions), first, end, count: end - first }
  try {
    return locate({
      source,
      insert: insert && resolve(insert),
      reference: reference && resolve(reference),
    })
  } catch (error) {
    // For ambiguous matches, return evidence without creating an applicable plan.
    if (error.evidence?.candidates?.length > 1) {
      error.previews = error.evidence.candidates
        .filter(
          (c) =>
            c.score >= error.evidence.thresholds.minimumScore &&
            c.matched >= error.evidence.thresholds.minimumMatches,
        )
        .slice(0, 3)
        .map(({ first, end }) => ({
          first,
          end,
          png: still(source, Math.floor((first + end - 1) / 2)).toString('base64'),
        }))
    }
    throw error
  }
}

// Deliberately no file paths in the contract. Hosts bind their own local files.
export async function plan({
  source,
  reference,
  insert,
  first,
  end,
  out,
  reason = '',
  audio = 'preserve',
}) {
  source = resolve(source)
  check(
    [!!reference, !!insert, first !== undefined || end !== undefined].filter(Boolean).length === 1,
    'Choose one of reference, insert or first + end.',
  )
  const method = reference ? 'reference' : insert ? 'insert' : 'frames'
  const { evidence, ...scene } = target({ source, reference, insert, first, end, method })
  const patch = validate(
    contract.parse({
      version: 1,
      method,
      reason,
      duration: 'preserve',
      audio,
      scene,
      sourceSha256: await hash(source),
      insertSha256: await optionalHash(insert),
    }),
  )
  if (audio === 'voice') check((await probeRetake(source)).hasAudio, 'Original voice track required.')
  const estimate = audio === 'voice' ? await voiceBudget(source, scene) : null
  out = resolve(out)
  const file = join(out, 'plan.cutproof.json')
  await mkdir(out, { mode: 0o700 })
  try {
    await writeFile(join(out, 'first.png'), still(source, scene.first), { flag: 'wx', mode: 0o600 })
    await writeFile(join(out, 'last.png'), still(source, scene.end - 1), { flag: 'wx', mode: 0o600 })
    if (evidence) await save(join(out, 'evidence.json'), evidence)
    if (estimate) await save(join(out, 'voice-budget.json'), estimate)
    await save(file, patch)
    return {
      plan: file,
      ...patch,
      ...(estimate ? { voiceBudget: estimate } : {}),
      seconds: scene.count / scene.fps,
      previews: ['first.png', 'last.png'],
    }
  } catch (error) {
    await rm(out, { recursive: true, force: true })
    throw error
  }
}

export async function checkVoice({ source, plan, clips }) {
  const patch = validate(await json(plan, contract))
  check(patch.audio === 'voice', 'Use a voice plan.')
  source = resolve(source)
  const actual = scan(source, dimensions)
  check(
    Object.keys(actual).every((k) => actual[k] === patch.scene[k]) &&
      (await hash(source)) === patch.sourceSha256,
    'Source changed since planning.',
  )
  return preflight(source, patch.scene, clips)
}

async function bind({ source, insert, plan }) {
  const p = validate(await json(plan, contract))
  const actual = scan(resolve(source), dimensions)
  const clip = scan(resolve(insert), dimensions)
  const s = p.scene
  check(
    Object.keys(actual).every((k) => actual[k] === s[k]) && (await hash(source)) === p.sourceSha256,
    'Source changed since planning.',
  )
  check(
    clip.total === s.count && clip.fps === s.fps && clip.width === s.width && clip.height === s.height,
    `Expected ${s.count} frames at ${s.fps} fps, ${s.width}x${s.height}.`,
  )
  const insertSha256 = await hash(insert)
  check(!p.insertSha256 || p.insertSha256 === insertSha256, 'Insert changed since planning.')
  return { patch: p, insertSha256, planSha256: await hash(plan) }
}

export async function apply({ source, insert, plan, out, srt, clips, progress = false }) {
  const { patch, insertSha256, planSha256 } = await bind({ source, insert, plan })
  check(
    patch.audio === 'voice' ? Array.isArray(clips) && clips.length : !clips && !progress,
    'Voice inputs must match planned audio mode.',
  )
  const narration = clips?.map((c) => c.text.trim()).join('') || ''
  check(narration.length <= 16000, 'Narration too long.')
  if (srt) await captions(srt)
  const originalSrtSha256 = await optionalHash(srt)
  const result = await renderScene({ source, insert, out, srt, clips, progress }, patch.scene)
  try {
    check(
      (await hash(source)) === patch.sourceSha256 &&
        (await hash(insert)) === insertSha256 &&
        (await hash(plan)) === planSha256 &&
        (await optionalHash(srt)) === originalSrtSha256,
      'Inputs changed during rendering.',
    )
    const path = join(resolve(out), 'result.cutproof.json')
    const record = receipt.parse({
      version: 1,
      planSha256,
      insertSha256,
      videoSha256: await hash(result.video),
      originalSrtSha256,
      srtSha256: await optionalHash(result.srt),
      narration,
      progress,
    })
    await save(path, record)
    return { ...result, receipt: path, sha256: record.videoSha256 }
  } catch (error) {
    await rm(out, { recursive: true, force: true })
    throw error
  }
}

async function audioDigest(file, seconds) {
  if (!(await probeRetake(file)).hasAudio) return null
  return media([
    ...inp(resolve(file)),
    '-map',
    '0:a:0',
    '-t',
    String(seconds),
    '-c:a',
    'pcm_s16le',
    '-f',
    'hash',
    '-hash',
    'sha256',
    'pipe:1',
  ])
    .toString()
    .trim()
}

// Re-decode the artifact, ignoring the renderer's original verdict.
export async function verify({ source, insert, plan, out, srt }) {
  const { patch, insertSha256, planSha256 } = await bind({ source, insert, plan })
  const record = await json(join(out, 'result.cutproof.json'), receipt)
  const output = resolve(out, 'movie.mp4')
  const subtitle = record.srtSha256 ? join(out, 'movie.srt') : null
  const sourceSrt = await captions(srt),
    text = await captions(subtitle)
  check(
    record.planSha256 === planSha256 &&
      record.insertSha256 === insertSha256 &&
      record.originalSrtSha256 === (await optionalHash(srt)) &&
      record.srtSha256 === (await optionalHash(subtitle)) &&
      (patch.audio === 'voice') === !!record.narration,
    'Patch inputs or captions changed.',
  )
  const { narration, progress } = record
  const input = {
    source: resolve(source),
    insert: resolve(insert),
    output,
    sourceSrt,
    srt: text,
    ff,
    narration,
    progress,
    ...patch.scene,
  }
  check((await lstat(output)).isFile(), 'Expected regular MP4 output.')
  const sha256 = await hash(output)
  const video = await videoCheck(input)
  let audio
  if (narration) audio = audioCheck(input)
  else {
    const seconds = input.total / input.fps
    const original = await audioDigest(source, seconds),
      result = await audioDigest(output, seconds)
    audio = { ok: original === result, mode: 'decoded-pcm', original, result }
  }
  const integrity = sha256 === record.videoSha256
  const captionsOk = !!narration || text === sourceSrt
  return {
    ok: integrity && video.ok && audio.ok && captionsOk,
    sha256,
    integrity,
    video,
    audio,
    captionsOk,
  }
}
