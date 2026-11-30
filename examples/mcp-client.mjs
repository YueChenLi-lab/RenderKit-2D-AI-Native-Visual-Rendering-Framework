import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const params = process.argv.slice(2);
const outputRoot = resolve(params.find(arg => arg !== '--png') ?? 'artifacts/mcp-demo');
const usePng = params.includes('--png');
const browser = process.env.RENDERKIT_CHROMIUM_PATH;
const client = new Client({ name: 'renderkit-example', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['dist/packages/mcp/src/index.js'],
  cwd,
  env: {
    RENDERKIT_MCP_INPUT_ROOT: resolve(cwd, 'examples'),
    RENDERKIT_MCP_OUTPUT_ROOT: outputRoot,
    ...(browser ? { RENDERKIT_CHROMIUM_PATH: browser } : {}),
  },
  stderr: 'inherit',
});

try {
  await client.connect(transport);
  const listing = await client.listTools();
  const calls = [];
  for (const name of ['validate_document', 'build_web', 'build_pptx', 'export_preview']) {
    const result = await client.callTool({ name, arguments: {
      document: { kind: 'file', path: 'demo.json' },
      ...(name === 'export_preview' && usePng ? { format: 'png', slideIndex: 2 } : {}),
    } });
    calls.push({ name, result: result.structuredContent ?? result.content });
    if (result.isError) process.exitCode = 1;
  }
  console.log(JSON.stringify({ outputRoot, tools: listing.tools.map(tool => tool.name), calls }, null, 2));
} finally { await client.close(); }
