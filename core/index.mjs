import { mkdir, mkdtemp, link, writeFile, rm, lstat, readFile } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { locate } from './locate.mjs'
import { renderRetake, probeRetake } from './render.mjs'
import { prepareVoice } from './voice.mjs'
import { audioCheck } from './audio-check.mjs'
import { videoCheck } from './video-check.mjs'
import { decisions, repair } from './repair.mjs'
import { hash, ff, parse } from './common.mjs'

export { prepareVoice, audioCheck, renderRetake }
export function findScene({ source, insert }) {
  return locate({ source: resolve(source), insert: resolve(insert) })
}
async function captions(file) {
  if (!file) return ''
  const stats = await lstat(file)
  if (!stats.isFile() || stats.size > 1_000_000) throw Error('Expected a local SRT up to 1 MB.')
  const text = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '')
  const cues = parse(text)
  if (
    !cues.length ||
    cues.some(
      (c, i) =>
        !Number.isInteger(c.id) || !c.text || !(c.end > c.start) || (i && c.start < cues[i - 1].end),
    )
  )
    throw Error('Expected non-overlapping SRT cues.')
  return text
}

/** Produce a new, self-contained result directory. Never overwrite a previous cut. */
export async function replaceScene({ source, insert, out, srt, clips, progress = false }) {
  source = resolve(source)
  insert = resolve(insert)
  out = resolve(out)
  if (
    await lstat(out).catch((e) => {
      if (e.code !== 'ENOENT') throw e
    })
  )
    throw Error('Output already exists. Choose a new directory.')
  const scene = findScene({ source, insert })
  const { first, end: stop, fps, width, height, total } = scene
  const start = first / fps,
    end = stop / fps
  const sourceSrt = await captions(srt)
  const [src, patch] = await Promise.all([probeRetake(source), probeRetake(insert)])
  if (
    src.width !== patch.width ||
    src.height !== patch.height ||
    src.width !== width ||
    src.height !== height
  )
    throw Error('Match the insert dimensions and orientation to the source.')
  if (clips && (!src.hasAudio || width !== 1280 || height !== 720 || first === 0 || stop === total))
    throw Error('Voice matching requires a 1280x720 recording with audio and context on both sides.')
  if (progress && !clips) throw Error('Progress preservation is only available for narrated clips.')
  await mkdir(dirname(out), { recursive: true })
  const dir = await mkdtemp(join(dirname(out), '.cutproof-'))
  let own = false
  try {
    const voice = clips ? join(dir, 'new.wav') : undefined
    const dub = clips ? await prepareVoice({ source, start, end, fps, clips, output: voice }) : null
    const narration = clips?.map((c) => c.text.trim()).join('') || ''
    const initial = join(dir, 'initial.mp4')
    const result = await renderRetake({
      source,
      sourceSrt,
      insert,
      output: initial,
      voice,
      cues: dub?.cues,
      start,
      end,
      style: 'focus',
      burn: !!dub,
      progress,
    })
    const check = async (output, srt) => {
      const input = { source, insert, ff, output, sourceSrt, srt, narration, progress, ...scene }
      const video = await videoCheck(input)
      const audio = dub ? audioCheck(input) : null
      return { ok: video.ok && (!audio || audio.ok), video, audio }
    }
    let file = initial,
      text = result.srt
    const checks = [await check(file, text)]
    let adjustments = null
    if (dub) {
      const plan = decisions(checks[0], fps)
      if (plan.required) {
        const retry = await repair({
          source,
          sourceSrt,
          insert,
          output: file,
          srt: text,
          scene,
          audit: checks[0],
          plan,
          dest: dir,
          progress,
        })
        file = retry.output
        text = retry.srt
        adjustments = { plan, offsets: retry.offsets }
        checks.push(await check(file, text))
      }
    }
    const final = checks.at(-1)
    if (!final.ok || (dub && decisions(final, fps).required)) {
      const issues = [...final.video.issues, ...(final.audio?.issues || [])]
      throw Object.assign(
        Error(
          'Seam check failed. ' +
            (issues.map((x) => x.message).join(' ') || 'Timing or level mismatch.'),
        ),
        { checks },
      )
    }
    const report = {
      version: 1,
      start,
      end,
      duration: total / fps,
      scene,
      mode: dub ? 'voice' : 'keep-audio',
      voice: dub?.audioMatch,
      checks,
      adjustments,
      sha256: await hash(file),
    }
    await mkdir(out, { mode: 0o700 })
    own = true
    await link(file, join(out, 'movie.mp4'))
    if (text) await writeFile(join(out, 'movie.srt'), text, { flag: 'wx', mode: 0o600 })
    await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
    return {
      start,
      end,
      duration: report.duration,
      video: join(out, 'movie.mp4'),
      srt: text ? join(out, 'movie.srt') : null,
      report: join(out, 'report.json'),
    }
  } catch (e) {
    if (own) await rm(out, { recursive: true, force: true })
    throw e
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
