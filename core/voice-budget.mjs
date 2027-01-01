import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rate, analyseSource } from './voice-fit.mjs'
import { prepareVoice } from './voice.mjs'
import { previewAudio } from './render.mjs'
import { audioCheck } from './audio-check.mjs'
import { decisions } from './repair.mjs'
import { ff } from './common.mjs'

const round = (n) => Math.round(n * 10000) / 10000
function windowFor(source, { first, end, fps }) {
  return {
    source,
    start: first / fps,
    end: end / fps,
    fps,
    budget: Math.round(((end - first) * rate) / fps),
  }
}
export async function voiceBudget(source, scene) {
  const options = windowFor(source, scene)
  const { head, tail, margins, pause, target } = await analyseSource(options)
  const kept = (head.length + tail.length) / 2
  const usable = options.budget - kept
  const measured = margins.entry !== null && margins.exit !== null
  const span = Math.max(0, usable - (margins.entry ?? 0) - (margins.exit ?? 0))
  const seconds = span / rate
  const phrases = Math.min(32, Math.max(1, Math.round(seconds / 1.65)))
  const phrasing = Math.min(pause / rate, (seconds / phrases) * 0.25)
  const speech = seconds - (phrases - 1) * phrasing
  return {
    windowSeconds: round(options.budget / rate),
    reservedOriginalSeconds: round(kept / rate),
    leadingQuietSeconds: margins.entry === null ? null : round(margins.entry / rate),
    trailingQuietSeconds: margins.exit === null ? null : round(margins.exit / rate),
    speechSpanSeconds: round(seconds),
    spanMeasured: measured,
    suggestedPhrases: phrases,
    targetPhraseGapSeconds: round(phrasing),
    targetSpokenSeconds: round(speech),
    approximateHanCharacters: Math.floor(speech * 4.5),
    targetLUFS: round(target),
    frameToleranceSeconds: round(1 / scene.fps),
    advice:
      'Speech span includes pauses between phrases. Supply separate short WAVs, one per subtitle, without added padding. The engine supplies edge silence. Count spoken syllables, including numbers. Run cutproof_check_voice with the actual WAVs before apply. Null margins are unknown; estimates are not a pass.',
  }
}

// Report actual encoded edge timing, including any silence outside the shot.
// A positive gap delta means the replacement leaves too much silence.
export function voiceFeedback(audio, fps, video) {
  const issues = [...audio.issues, ...(video?.issues || [])].map(({ reason, ...safe }) => safe)
  const { entry, exit, insertLU } = audio.delta
  const next = []
  const lengths = {}
  if (audio.source && audio.output) {
    for (const [key, x] of Object.entries({ original: audio.source, replacement: audio.output })) {
      lengths[key] = {
        entryGap: x.entry.gap,
        exitGap: x.exit.gap,
        internalMax: x.longestInternalSilence,
      }
    }
    const max = Math.max(
      audio.policy.internalFloor,
      audio.source.longestInternalSilence + audio.policy.maxExtraInternalGap,
    )
    lengths.allowedInternalMax = round(max)
    const excess = audio.output.longestInternalSilence - max
    if (excess > 0)
      next.push(
        'Shorten the longest internal pause by at least ' +
          round(excess) +
          ' s. If the engine distributed spare time, lengthen the spoken lines or split into more phrases.',
      )
    const delta = (entry ?? 0) + (exit ?? 0)
    if (Math.abs(delta) > 1 / fps)
      next.push(
        (delta < 0 ? 'Shorten' : 'Lengthen') +
          ' the span from first to last spoken sound by about ' +
          round(Math.abs(delta)) +
          ' s. Re-record or rewrite; do not truncate words.',
      )
    if (Math.abs(entry) > 1 / fps || Math.abs(exit) > 1 / fps)
      next.push(
        'Use separate WAVs with no added head/tail padding. Positive delta means excess silence at that edge.',
      )
  }
  if (Math.abs(insertLU) > 0.5)
    next.push('Check recording level and clipping. Loudness change is ' + insertLU + ' LU.')
  if (!next.length && issues.length)
    next.push('Inspect the issue codes and affected intervals before retrying.')
  return {
    gapSeconds: lengths,
    deltaSeconds: { entry, exit },
    loudnessChangeLU: insertLU,
    frameToleranceSeconds: round(1 / fps),
    issues,
    next,
  }
}

export async function preflight(source, scene, clips) {
  const dir = await mkdtemp(join(tmpdir(), 'cutproof-voice-'))
  try {
    const options = windowFor(source, scene)
    const voice = join(dir, 'mix.wav'),
      output = join(dir, 'audio.mp4')
    const { audioMatch, cues } = await prepareVoice({ ...options, clips, output: voice })
    await previewAudio({ ...options, voice, output })
    const audio = audioCheck({ source, output, ff, ...scene })
    const decision = decisions({ audio, video: { ok: true, issues: [] } }, scene.fps)
    return {
      ready: audio.ok && !decision.required,
      scope: 'audio only; apply and verify remain required',
      ...voiceFeedback(audio, scene.fps),
      wavSeconds: audioMatch.voiceSeconds,
      cues,
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
