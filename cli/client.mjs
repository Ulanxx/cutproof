import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { version } from '../core/version.mjs'

// Launch a single, temporary stdio server. No listener or global configuration.
export async function withCutproof(root, run) {
  const client = new Client({ name: 'cutproof-local-client', version })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('cutproof.mjs', import.meta.url)), 'mcp', '--root', root],
  })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    const call = async (name, args) => {
      const response = await client.callTool({ name: 'cutproof_' + name, arguments: args }, undefined, {
        timeout: 900000,
      })
      if (response.isError)
        throw Object.assign(Error(response.content[0].text), { previews: response.content.slice(1) })
      if (!response.structuredContent) throw Error('Missing Cutproof result.')
      return response.structuredContent
    }
    return await run(
      call,
      tools.map((t) => t.name),
      client.getServerVersion(),
    )
  } finally {
    await client.close()
  }
}
