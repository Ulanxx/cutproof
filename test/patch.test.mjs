import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
  appendFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { media, inp } from '../core/common.mjs'
import { plan, apply, verify } from '../core/index.mjs'
import { withCutproof } from '../cli/client.mjs'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'patch-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const local = (name) => join(root, name)
  const source = local('source.mp4'),
    insert = local('insert.mp4'),
    reference = local('still.png')
  const lavfi = (name) => ['-f', 'lavfi', '-i', name + '=size=640x360:rate=24:duration=1']
  const pattern = lavfi('smptebars')
  media([
    ...lavfi('color'),
    ...pattern,
    ...lavfi('color'),
    '-f',
    'lavfi',
    '-i',
    'sine=duration=3:sample_rate=48000',
    '-filter_complex',
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map',
    '[v]',
    '-map',
    '3:a',
    '-c:a',
    'aac',
    '-c:v',
    'libx264',
    source,
  ])
  media([...pattern, '-vf', 'drawbox=x=90:y=85:w=110:h=100:color=red:t=fill', '-c:v', 'libx264', insert])
  media([...inp(source), '-ss', '1.5', '-frames:v', '1', reference])
  return { root, local, source, insert, reference }
}

test('Plan before recording from one still, then apply and independently detect altered output', async (t) => {
  const { source, insert, reference, local } = fixture(t)
  const p = await plan({ source, reference, out: local('plan') })
  assert.deepEqual([p.scene.first, p.scene.end, p.scene.count], [24, 48, 24])
  assert.ok(existsSync(local('plan/first.png')) && existsSync(local('plan/last.png')))
  const opts = { source, insert, plan: p.plan, out: local('take') }
  const result = await apply(opts)
  const v = await verify(opts)
  assert.ok(v.ok, JSON.stringify(v))
  assert.equal(v.video.picture.outside.frames, 48)
  assert.equal(v.audio.original, v.audio.result)
  await assert.rejects(apply(opts), /already exists/)
  copyFileSync(source, result.video)
  const bad = await verify(opts)
  assert.equal(bad.ok, false)
  assert.equal(bad.integrity, false)
  assert.equal(bad.video.picture.inside.belowThreshold, 24)
})

test('Explicit ranges reject incompatible footage, changed inputs, ambiguity and malformed plans', async (t) => {
  const { source, insert, local } = fixture(t)
  const p = await plan({ source, first: 25, end: 48, out: local('short') })
  const args = { source, insert, plan: p.plan, out: local('take') }
  await assert.rejects(apply(args), /Expected 23 frames/)
  await assert.rejects(plan({ source, insert, first: 0, end: 5, out: local('extra') }), /Choose one/)
  await assert.rejects(plan({ source, first: 1, end: 80, out: local('range') }), /Invalid patch/)
  const matching = await plan({ source, insert, out: local('matching') })
  const tampered = JSON.parse(readFileSync(p.plan))
  tampered.scene.end = 4000
  writeFileSync(p.plan, JSON.stringify(tampered))
  await assert.rejects(apply(args), /Invalid patch/)
  appendFileSync(insert, 'changed')
  await assert.rejects(apply({ ...args, plan: matching.plan }), /Insert changed/)
  appendFileSync(source, 'changed')
  await assert.rejects(apply({ ...args, plan: matching.plan }), /Source changed/)
  assert.ok(!existsSync(args.out))
})

test('Real MCP stdio handshake and full round trip, limited to a dedicated workspace', async (t) => {
  const { root, source, local } = fixture(t)
  symlinkSync(source, local('link.mp4'))
  symlinkSync(tmpdir(), local('alias'))
  const args = { source: 'source.mp4', insert: 'insert.mp4' }
  await withCutproof(root, async (call, names) => {
    assert.deepEqual(names.sort(), [
      'cutproof_apply',
      'cutproof_check_voice',
      'cutproof_plan',
      'cutproof_verify',
    ])
    for (const source of [
      '../source.mp4',
      'link.mp4',
      local('source.mp4'),
      'https://example.invalid/a.mp4',
    ])
      await assert.rejects(call('plan', { ...args, source, out: 'forbidden' }))
    assert.equal(existsSync(local('forbidden')), false)
    const p = await call('plan', { ...args, out: 'plan' })
    assert.equal(p.plan, 'plan/plan.cutproof.json')
    const job = { ...args, plan: 'plan', out: 'take' }
    await assert.rejects(call('apply', { ...job, plan: 'alias' }))
    const result = await call('apply', job)
    assert.equal(result.video, 'take/movie.mp4')
    const v = await call('verify', job)
    assert.equal(v.ok, true, JSON.stringify(v))
    assert.equal(v.sha256, result.sha256)
  })
})

test('Repeated shots stop the MCP plan and return candidate images without a usable patch', async (t) => {
  const { root, insert, source, local } = fixture(t)
  media([
    ...inp(insert),
    ...inp(source),
    '-filter_complex',
    '[0:v]split=2[a][b];[1:v]trim=end_frame=24,setsar=1[c];[a][c][b]concat=n=3:v=1:a=0[v]',
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    local('twins.mp4'),
  ])
  await withCutproof(root, async (call) => {
    await assert.rejects(
      call('plan', { source: 'twins.mp4', insert: 'insert.mp4', out: 'blocked' }),
      (e) => {
        const message = JSON.parse(e.message)
        assert.equal(message.code, 'AUTO_LOCATE_UNCERTAIN')
        assert.equal(e.previews.length, 2)
        assert.ok(e.previews.every((image) => image.data.startsWith('iVBOR')))
        return true
      },
    )
  })
  assert.equal(existsSync(local('blocked')), false)
})
