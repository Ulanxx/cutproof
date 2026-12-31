#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { findScene, replaceScene } from '../core/index.mjs'

const usage = `Cutproof — local scene replacement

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
      port: { type: 'string' },
    },
  })
  if (values.help) return console.log(usage)
  const [action = 'serve', source, insert] = positionals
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
  if (action !== 'render' || !values.out) throw Error(usage)
  let clips
  if (values.voice) {
    const file = resolve(values.voice)
    const list = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(list) || !list.length || list.length > 256)
      throw Error('Expected 1 to 256 clips.')
    clips = list.map((c) => ({ file: resolve(dirname(file), c.file), text: c.text }))
  }
  console.log(JSON.stringify(await replaceScene({ ...values, source, insert, clips })))
}
run().catch((e) => {
  console.error(e.message)
  process.exitCode = 1
})
