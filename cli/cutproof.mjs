#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { findScene, replaceScene, plan, apply, verify } from '../core/index.mjs'

const usage = `Cutproof — local scene replacement

  cutproof mcp --root /absolute/workspace
  cutproof plan SOURCE.mp4 [INSERT.mp4 | --reference frame.png | --first N --end N]
                --out PLAN_FOLDER [--audio preserve|voice] [--reason TEXT]
  cutproof apply SOURCE.mp4 INSERT.mp4 --plan PLAN_FILE --out NEW_DIRECTORY
                 [--srt SOURCE.srt] [--voice clips.json] [--progress]
  cutproof verify SOURCE.mp4 INSERT.mp4 --plan PLAN_FILE --out RESULT_DIRECTORY [--srt SOURCE.srt]
  cutproof serve [--port 0]
  cutproof locate ORIGINAL.mp4 INSERT.mp4
  cutproof render ORIGINAL.mp4 INSERT.mp4 --out NEW_DIRECTORY
                  [--srt ORIGINAL.srt] [--voice clips.json] [--progress]

No arguments opens a local server. Clip paths in the optional JSON array
are relative to that file. Each item has a text and file (WAV) field.`
async function run() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      out: { type: 'string' },
      srt: { type: 'string' },
      voice: { type: 'string' },
      progress: { type: 'boolean' },
      ...Object.fromEntries(
        ['root', 'reference', 'first', 'end', 'reason', 'audio', 'plan'].map((k) => [
          k,
          { type: 'string' },
        ]),
      ),
      port: { type: 'string' },
    },
  })
  if (values.help) return console.log(usage)
  const [action = 'serve', source, insert] = positionals
  if (action === 'mcp' && positionals.length === 1)
    return (await import('./mcp.mjs')).serveMcp(values.root)
  if (action === 'plan' && source && values.out && positionals.length <= 3) {
    for (const key of ['first', 'end']) if (values[key] != null) values[key] = Number(values[key])
    return console.log(JSON.stringify(await plan({ ...values, source, insert })))
  }
  if (action === 'serve' && positionals.length <= 1) {
    const port = Number(values.port ?? 0)
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid port.')
    const { serve } = await import('./server.mjs')
    const { url, close } = await serve(port)
    console.log('Cutproof  ' + url + '\nPress Ctrl+C to stop and clear temporary files.')
    process.once('SIGINT', close)
    process.once('SIGTERM', close)
    return
  }
  if (positionals.length !== 3) throw Error(usage)
  if (action === 'locate') return console.log(JSON.stringify(findScene({ source, insert }), null, 2))
  if (
    !['render', 'apply', 'verify'].includes(action) ||
    !values.out ||
    (action !== 'render' && !values.plan)
  )
    throw Error(usage)
  if (action === 'verify') {
    const result = await verify({ ...values, source, insert })
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
    return
  }
  let clips
  if (values.voice) {
    const file = resolve(values.voice)
    const list = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(list) || !list.length || list.length > 256)
      throw Error('Expected 1 to 256 clips.')
    clips = list.map((c) => ({ file: resolve(dirname(file), c.file), text: c.text }))
  }
  console.log(
    JSON.stringify(
      await (action === 'apply' ? apply : replaceScene)({ ...values, source, insert, clips }),
    ),
  )
}
run().catch((e) => {
  console.error(
    e.evidence?.candidates
      ? JSON.stringify({
          code: e.code,
          message: e.message,
          candidates: e.evidence.candidates.slice(0, 5),
        })
      : e.message,
  )
  process.exitCode = 1
})
