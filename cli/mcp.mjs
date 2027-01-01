import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { lstat, realpath } from 'node:fs/promises'
import { join, isAbsolute, relative } from 'node:path'
import { plan, checkVoice, apply, verify } from '../core/index.mjs'
import { version } from '../core/version.mjs'

const name = z
  .string()
  .min(1)
  .max(180)
  .regex(/^[^./\\:\x00-\x1f][^/\\:\x00-\x1f]*$/)
const movie = name.regex(/\.mp4$/i)
const folder = name.describe('Single directory name in the workspace, no path separators.')
const base = { source: movie, out: folder }
const job = {
  ...base,
  insert: movie,
  plan: folder.describe('Name of directory created by cutproof_plan.'),
  srt: name.regex(/\.srt$/i).optional(),
}
const recordings = z
  .array(
    z.strictObject({
      file: name.regex(/\.wav$/i),
      text: z.string().min(1).max(500),
    }),
  )
  .min(1)
  .max(32)
const tools = [
  [
    'plan',
    plan,
    'Create a shot plan and boundary stills in a new directory. Choose one of a reference image, a matching insert MP4, or zero-based first and exclusive end frames. Use audio=voice for new narration. Read voiceBudget, then check WAVs with cutproof_check_voice before rendering.',
    {
      ...base,
      insert: movie.optional(),
      reference: name.regex(/\.(png|jpe?g)$/i).optional(),
      first: z.int().nonnegative().optional(),
      end: z.int().positive().optional(),
      audio: z.enum(['preserve', 'voice']).optional(),
      reason: z.string().max(1000).optional(),
    },
  ],
  [
    'check_voice',
    checkVoice,
    'Before apply, measure actual local WAVs against a voice plan using the renderer audio mix and timing checks. No video is rendered. If ready is false, adjust speech per next and recheck. Requires plan directory name.',
    { source: movie, plan: job.plan, clips: recordings },
  ],
  [
    'apply',
    apply,
    'Render a planned replacement into a new output directory. For voice, first use cutproof_check_voice. Supply the checked clips with identical text and order.',
    {
      ...job,
      progress: z.boolean().optional(),
      clips: recordings.optional(),
    },
  ],
  [
    'verify',
    verify,
    'Independently decode and check an existing output directory using the plan and original inputs. Inspect ok before adopting.',
    job,
  ],
]

export async function serveMcp(workspace) {
  if (!workspace || !isAbsolute(workspace)) throw Error('Provide --root /absolute/dedicated/workspace')
  const root = await realpath(workspace)
  if (!(await lstat(root)).isDirectory()) throw Error('Expected workspace directory.')
  const server = new McpServer({ name: 'cutproof', version })
  // Tool arguments are leaf names only. Never dereference a manifest-provided path.
  async function existing(file, directory = false) {
    const st = await lstat(file)
    if (directory ? !st.isDirectory() : !st.isFile())
      throw Error('Expected a regular local workspace entry.')
    return file
  }
  let busy = false
  for (const [action, run, description, schema] of tools) {
    server.registerTool(
      'cutproof_' + action,
      {
        description,
        inputSchema: z.strictObject(schema),
        annotations: {
          readOnlyHint: ['verify', 'check_voice'].includes(action),
          destructiveHint: false,
          openWorldHint: false,
        },
      },
      async (args) => {
        if (busy) return { isError: true, content: [{ type: 'text', text: 'Workspace busy.' }] }
        busy = true
        try {
          const options = { ...args, ...(args.out ? { out: join(root, args.out) } : {}) }
          for (const k of ['source', 'insert', 'reference', 'srt'])
            if (args[k]) options[k] = await existing(join(root, args[k]))
          if (args.plan)
            options.plan = await existing(
              join(await existing(join(root, args.plan), true), 'plan.cutproof.json'),
            )
          if (args.clips)
            options.clips = await Promise.all(
              args.clips.map(async (c) => ({ ...c, file: await existing(join(root, c.file)) })),
            )
          if (action === 'verify') await existing(options.out, true)
          const data = await run(options)
          const result = { ...data }
          for (const k of ['plan', 'video', 'report', 'srt', 'receipt'])
            if (typeof result[k] === 'string') result[k] = relative(root, result[k])
          return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
        } catch (e) {
          const error = {
            message: e.message.replaceAll(root, '<workspace>'),
            code: e.code || 'PATCH_FAILED',
          }
          if (e.diagnostics) error.diagnostics = e.diagnostics
          if (e.evidence?.candidates) error.candidates = e.evidence.candidates.slice(0, 5)
          if (e.previews) error.previewFrames = e.previews.map(({ first, end }) => ({ first, end }))
          const images = (e.previews || []).map((p) => ({
            type: 'image',
            mimeType: 'image/png',
            data: p.png,
          }))
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(error) }, ...images] }
        } finally {
          busy = false
        }
      },
    )
  }
  await server.connect(new StdioServerTransport())
}
