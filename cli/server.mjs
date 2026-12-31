import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, readFile } from 'node:fs/promises'
import { createWriteStream, createReadStream } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'
import { execFile } from 'node:child_process'
import Busboy from 'busboy'

const cli = fileURLToPath(new URL('./cutproof.mjs', import.meta.url))
const assets = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/style.css', 'style.css'],
  ['/app.js', 'app.js'],
])
const types = {
  html: 'text/html; charset=utf-8',
  css: 'text/css',
  js: 'text/javascript',
  mp4: 'video/mp4',
  srt: 'application/x-subrip',
  json: 'application/json',
}
const max = 256 * 1024 * 1024
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': types.json })
  res.end(JSON.stringify(body))
}
async function upload(req, dir) {
  const size = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(size) || size <= 0 || size > max * 2 + 1100000)
    throw Error('Select two MP4 files up to 256 MiB each.')
  const form = Busboy({
    headers: req.headers,
    limits: { fields: 0, files: 3, parts: 4, fileSize: max + 1 },
  })
  const files = new Map(),
    writes = []
  let bad = false
  for (const name of ['filesLimit', 'fieldsLimit', 'partsLimit'])
    form.on(name, () => {
      bad = true
    })
  form.on('file', (key, input) => {
    if (!['source', 'insert', 'srt'].includes(key) || files.has(key)) {
      bad = true
      input.resume()
      return
    }
    const file = join(dir, key + (key === 'srt' ? '.srt' : '.mp4'))
    files.set(key, file)
    let n = 0
    input.on('limit', () => {
      bad = true
    })
    input.on('data', (chunk) => {
      n += chunk.length
      if (n > (key === 'srt' ? 1000000 : max)) bad = true
    })
    writes.push(
      pipeline(input, createWriteStream(file, { flags: 'wx', mode: 0o600 })).catch(() => {
        bad = true
      }),
    )
  })
  try {
    await pipeline(req, form)
  } finally {
    await Promise.all(writes)
  }
  if (bad || !files.has('source') || !files.has('insert'))
    throw Error('Expected a source, an insert, and optionally one SRT.')
  return files
}

async function download(req, res, path) {
  const { size } = await stat(path)
  const mime = types[path.split('.').at(-1)]
  let start = 0,
    end = size - 1
  const range = req.headers.range
  if (range) {
    const match = range.match(/^bytes=(\d+)-(\d*)$/)
    if (match) {
      start = +match[1]
      if (match[2]) end = Math.min(end, +match[2])
    }
    if (!match || start > end) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size })
      res.end()
      return
    }
    res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size)
  }
  res.writeHead(range ? 206 : 200, {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
  })
  if (req.method === 'HEAD') return res.end()
  await pipeline(createReadStream(path, { start, end }), res)
}

export async function serve(port = 0) {
  const dir = await mkdtemp(join(tmpdir(), 'cutproof-'))
  const jobs = new Map()
  let url,
    busy = false,
    child,
    closing = false
  const app = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
    )
    const fail = (status, error) => json(res, status, { ok: false, error })
    try {
      if (
        closing ||
        'http://' + req.headers.host !== url ||
        (req.headers.origin && req.headers.origin !== url)
      )
        return fail(403, 'Local access only.')
      if (req.method === 'GET' || req.method === 'HEAD') {
        const asset = assets.get(req.url)
        if (asset) {
          const data = await readFile(new URL('../web/' + asset, import.meta.url))
          res.writeHead(200, { 'Content-Type': types[asset.split('.').at(-1)] })
          return res.end(data)
        }
        const route = req.url.match(/^\/result\/([a-f0-9-]+)\/(movie\.mp4|movie\.srt|report\.json)$/)
        if (route && jobs.has(route[1]))
          return await download(req, res, join(jobs.get(route[1]), 'result', route[2]))
        return fail(404, 'No result found.')
      }
      if (
        req.method !== 'POST' ||
        req.url !== '/api/render' ||
        req.headers['x-cutproof'] !== 'local' ||
        req.headers.origin !== url
      )
        return fail(403, 'Use the local workspace.')
      if (busy) return fail(409, 'A render is already running.')
      busy = true
      const id = randomUUID()
      let folder
      try {
        folder = await mkdtemp(join(dir, 'job-'))
        const files = await upload(req, folder)
        if (closing) throw Error('Server closed.')
        const args = [
          cli,
          'render',
          files.get('source'),
          files.get('insert'),
          '--out',
          join(folder, 'result'),
        ]
        if (files.has('srt')) args.push('--srt', files.get('srt'))
        const result = await new Promise((ok, reject) => {
          child = execFile(process.execPath, args, { timeout: 720000 }, (error, out, err) => {
            if (error)
              return reject(
                Error(err.trim().split('\n')[0].slice(0, 300) || 'Could not render the files.'),
              )
            try {
              ok(JSON.parse(out))
            } catch {
              reject(Error('Unexpected render output.'))
            }
          })
        })
        for (const path of files.values()) await rm(path)
        jobs.set(id, folder)
        if (jobs.size > 3) {
          const first = jobs.keys().next().value
          const old = jobs.get(first)
          jobs.delete(first)
          await rm(old, { recursive: true, force: true })
        }
        const base = '/result/' + id + '/'
        json(res, 200, {
          ...result,
          ok: true,
          video: base + 'movie.mp4',
          srt: result.srt ? base + 'movie.srt' : null,
          report: base + 'report.json',
        })
      } finally {
        busy = false
        child = null
        if (folder && !jobs.has(id)) await rm(folder, { recursive: true, force: true })
      }
    } catch (e) {
      if (!res.headersSent && !res.destroyed) fail(400, e.message.replaceAll(dir, '[temporary]'))
      else res.destroy()
    }
  })
  const close = async () => {
    if (closing) return
    closing = true
    app.close()
    app.closeAllConnections()
    child?.kill()
    await rm(dir, { recursive: true, force: true })
  }
  try {
    app.listen(port, '127.0.0.1')
    await once(app, 'listening')
    url = 'http://127.0.0.1:' + app.address().port
    return { url, close }
  } catch (e) {
    await close()
    throw e
  }
}
