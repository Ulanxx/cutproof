import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpeg from '@ffmpeg-installer/ffmpeg'
import { serve } from '../cli/server.mjs'
import { withCutproof } from '../cli/client.mjs'
import { replaceScene } from '../core/index.mjs'

const ff = (...args) => execFileSync(ffmpeg.path, ['-nostdin', '-v', 'error', ...args])
function demo(t) {
  const folder = mkdtempSync(join(tmpdir(), 'cutproof-test-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const source = join(folder, 'source.mp4'),
    insert = join(folder, 'insert.mp4')
  const pattern = 'smptebars=size=1280x720:rate=24:duration=3'
  const mute = "volume=0:enable='between(t,1.8,2.2)+between(t,4.8,5.2)'"
  ff(
    '-f',
    'lavfi',
    '-i',
    'color=black:size=1280x720:rate=24:d=2',
    '-f',
    'lavfi',
    '-i',
    pattern,
    '-f',
    'lavfi',
    '-i',
    'color=white:size=1280x720:rate=24:d=2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=340:sample_rate=48000:duration=7',
    '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a]' + mute + '[a]',
    '-map',
    '[v]',
    '-map',
    '[a]',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-c:a',
    'aac',
    source,
  )
  ff(
    '-f',
    'lavfi',
    '-i',
    pattern,
    '-vf',
    'drawbox=x=20:y=30:w=200:h=200:color=red:t=fill',
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    insert,
  )
  return { source, insert, folder }
}
test('loopback server accepts local uploads, preserves sound, streams verified video and clears results', async (t) => {
  const { source, insert } = demo(t)
  const { url, close } = await serve(0)
  t.after(close)
  const send = (body, origin) =>
    fetch(url + '/api/render', {
      method: 'POST',
      body,
      headers: { Origin: origin, 'X-Cutproof': 'local' },
    })
  assert.equal((await send(new FormData(), 'https://example.invalid')).status, 403)
  assert.match(await (await fetch(url)).text(), /Cutproof/)
  const data = new FormData()
  for (const [name, file] of Object.entries({ source, insert }))
    data.append(name, new Blob([readFileSync(file)], { type: 'video/mp4' }), name + '.mp4')
  const subtitle = '1\n00:00:00,200 --> 00:00:01,100\nHello.\n'
  data.append('srt', new Blob([subtitle]), 'cue.srt')
  const response = await send(data, url)
  const result = await response.json()
  assert(result.ok, JSON.stringify(result))
  assert.deepEqual([result.start, result.end, result.duration], [2, 5, 7])
  const movie = await fetch(url + result.video, { headers: { Range: 'bytes=0-99' } })
  assert.equal(movie.status, 206)
  assert.equal((await movie.arrayBuffer()).byteLength, 100)
  const report = await (await fetch(url + result.report)).json()
  assert.equal(report.checks[0].video.picture.inside.frames, 72)
  assert.equal(report.checks[0].video.picture.outside.frames, 96)
  assert.equal(await (await fetch(url + result.srt)).text(), subtitle)
})
test('render from local WAV clips produces synchronized captions and respects existing outputs', async (t) => {
  const { source, insert, folder } = demo(t)
  const file = join(folder, 'voice.wav')
  ff(
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=32000:duration=1',
    '-af',
    "volume=0:enable='lt(t,0.06)+gt(t,0.94)'",
    file,
  )
  const clips = [
    { text: 'Demo.', file },
    { text: 'Updated.', file },
  ]
  const out = join(folder, 'done')
  const result = await replaceScene({ source, insert, clips, out })
  const report = JSON.parse(readFileSync(result.report))
  assert.match(readFileSync(result.srt, 'utf8'), /Demo\.[\s\S]*Updated\./)
  assert(report.checks.at(-1).ok)
  await assert.rejects(replaceScene({ source, insert, out }), /already exists/)
})

test('MCP voice plan measures quiet margins, checks the mix before video and diagnoses overflow', async (t) => {
  const { folder } = demo(t)
  for (const duration of [1.2, 2.97]) {
    ff(
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=32000:duration=' + duration,
      '-af',
      "volume=0:enable='lt(t,0.04)+gt(t," + (duration - 0.04) + ")'",
      join(folder, duration + '.wav'),
    )
  }
  await withCutproof(folder, async (call) => {
    const source = 'source.mp4'
    const plan = 'shot'
    const { voiceBudget: b } = await call('plan', {
      source,
      first: 48,
      end: 120,
      audio: 'voice',
      out: plan,
    })
    assert.deepEqual(b, JSON.parse(readFileSync(join(folder, plan, 'voice-budget.json'))))
    assert.equal(b.windowSeconds, 3)
    assert.equal(b.spanMeasured, true)
    assert(Math.abs(b.speechSpanSeconds - 2.6) < 0.06, JSON.stringify(b))
    assert(b.targetSpokenSeconds < b.speechSpanSeconds)
    const before = readdirSync(folder)
    const short = { file: '1.2.wav', text: 'First.' }
    const long = { file: '2.97.wav', text: 'Second.' }
    const good = await call('check_voice', { source, plan, clips: [short, { ...short, text: 'Next.' }] })
    assert(good.ready, JSON.stringify(good))
    assert.equal(good.cues.length, 2)
    const mismatch = await call('check_voice', { source, plan, clips: [long] })
    assert.equal(mismatch.ready, false)
    assert.match(mismatch.next.join(' '), /Shorten/)
    assert(mismatch.deltaSeconds.entry + mismatch.deltaSeconds.exit < -0.1)
    const clips = [short, long]
    for (const [tool, extra] of [
      ['check_voice', {}],
      ['apply', { insert: 'insert.mp4', out: 'bad' }],
    ]) {
      await assert.rejects(call(tool, { source, plan, clips, ...extra }), (e) => {
        const { code, diagnostics: d } = JSON.parse(e.message)
        assert.equal(code, 'VOICE_OVERFLOW')
        assert.equal(d.clipIndex, 1)
        assert(d.shortenByAtLeastSeconds > 0)
        assert(Math.abs(d.remainingSeconds - 1.8) < 0.01)
        return true
      })
    }
    await assert.rejects(call('check_voice', { source: 'insert.mp4', plan, clips }), /Source changed/)
    assert.deepEqual(readdirSync(folder), before)
  })
})
