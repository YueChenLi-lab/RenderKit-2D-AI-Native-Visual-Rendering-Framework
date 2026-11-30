import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { execFile as run } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile, link, symlink, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { output, tools, type ToolOutput } from '../packages/mcp/src/contracts.js';
import { officeSemanticHashes } from '../packages/renderer-pptx/src/evidence.js';

const execFile = promisify(run);
const demo = { kind: 'file', path: 'demo.json' };
const repair = { kind: 'file', path: 'repair-needed.json' };
let sandbox: string;
let inputs: string;
let artifacts: string;
let client: Client;

async function connect(timeout?: number, legacy = false) {
  const session = new Client({ name: 'renderkit-integration', version: '1.0.0' },
    legacy ? { versionNegotiation: { mode: 'legacy' } } : undefined);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'packages/mcp/src/index.ts'],
    env: {
      RENDERKIT_MCP_INPUT_ROOT: inputs, RENDERKIT_MCP_OUTPUT_ROOT: artifacts,
      ...(timeout ? { RENDERKIT_MCP_TIMEOUT_MS: String(timeout) } : {}),
      ...(process.env.RENDERKIT_CHROMIUM_PATH ? { RENDERKIT_CHROMIUM_PATH: process.env.RENDERKIT_CHROMIUM_PATH } : {}),
      ...(process.env.DEBUG ? { DEBUG: process.env.DEBUG } : {}),
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => { if (process.env.DEBUG) process.stderr.write(chunk); });
  await session.connect(transport);
  return session;
}

async function invoke(name: string, args: Record<string, unknown>, session = client) {
  const response = await session.callTool({ name, arguments: args });
  if (!('structuredContent' in response)) throw new Error(`Missing structured result from ${name}: ${JSON.stringify(response)}`);
  const result = output.parse(response.structuredContent);
  expect(Boolean(response.isError)).toBe(result.status === 'error');
  return result;
}

function artifact(result: ToolOutput, suffix: string) {
  const ref = result.artifacts.find(item => item.path.endsWith('/' + suffix));
  expect(ref?.path).toMatch(/^call-[a-zA-Z0-9]+\/[a-z0-9.-]+$/);
  expect(ref?.sha256).toMatch(/^[a-f0-9]{64}$/);
  return readFile(join(artifacts, ref!.path));
}

beforeAll(async () => {
  const parent = resolve('.cache');
  await mkdir(parent, { recursive: true });
  sandbox = await mkdtemp(join(parent, 'mcp-test-'));
  inputs = join(sandbox, 'input');
  artifacts = join(sandbox, 'output');
  await mkdir(inputs);
  for (const name of ['demo.json', 'repair-needed.json']) {
    await writeFile(join(inputs, name), await readFile(join('examples', name)));
  }
  client = await connect();
});

afterAll(async () => {
  await client?.close();
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});

test('initializes, discovers six tools and supports the SDK legacy initialization handshake', async () => {
  const listing = await client.listTools();
  expect(listing.tools.map(tool => tool.name)).toEqual(Object.keys(tools));
  for (const tool of listing.tools) expect(tool.outputSchema?.properties).toHaveProperty('status');
  const legacy = await connect(undefined, true);
  try { expect((await legacy.listTools()).tools).toHaveLength(6); } finally { await legacy.close(); }
});

test('shares CLI planning and produces equivalent offline HTML and editable PPTX parts', async () => {
  const cli = join(sandbox, 'cli');
  await execFile(process.execPath, ['--import', 'tsx', 'packages/cli/src/index.ts', 'build', 'examples/demo.json', '--out', cli]);
  const validation = await invoke('validate_document', { document: demo });
  const web = await invoke('build_web', { document: demo });
  const pptx = await invoke('build_pptx', { document: demo });
  expect(validation.status).toBe('ok');
  expect(await artifact(validation, 'planned.json')).toEqual(await readFile(join(cli, 'planned.json')));
  expect(await artifact(web, 'index.html')).toEqual(await readFile(join(cli, 'index.html')));
  const pptxBytes = await artifact(pptx, 'deck.pptx');
  const actual = await JSZip.loadAsync(pptxBytes, { checkCRC32: true });
  const expected = await readFile(join(cli, 'deck.pptx'));
  const semanticParts = (zip: JSZip) => Object.keys(zip.files).filter(name => !zip.files[name].dir && name.startsWith('ppt/')).sort();
  expect(await officeSemanticHashes(pptxBytes)).toEqual(await officeSemanticHashes(expected));
  expect(semanticParts(actual).some(name => /ppt\/charts\/chart\d+\.xml/.test(name))).toBe(true);
  const xml = await Promise.all(semanticParts(actual).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name)).map(name => actual.file(name)!.async('string')));
  expect(xml.join('')).toMatch(/<a:tbl[ >]/);
  expect(xml.join('')).toMatch(/<p:txBody[ >]/);
}, 60_000);

test('audits, repairs and exports literal Markdown without executing scripts', async () => {
  const audit = await invoke('audit_layout', { document: repair });
  expect(audit.status).toBe('issues');
  expect(audit.diagnostics.some(issue => issue.code === 'out-of-bounds')).toBe(true);
  const fixed = await invoke('repair_layout', { document: repair, elementId: 'metrics-table', maxIterations: 3 });
  expect(fixed.status).toBe('ok');
  expect(fixed.metrics.repairIterations).toBeGreaterThan(0);
  const preview = await invoke('export_preview', { document: { kind: 'inline', format: 'markdown', text: '# Local\n## Test\n<script>alert(1)</script>\n<img src="https://example.org/a.png" />' } });
  const html = (await artifact(preview, 'index.html')).toString();
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toMatch(/<script\b|<img\b/);
}, 60_000);

test('returns schema, permission, resource and timeout diagnostics without creating failed artifacts', async () => {
  const before = await readdir(artifacts);
  await writeFile(join(sandbox, 'outside.json'), '{}');
  await link(join(sandbox, 'outside.json'), join(inputs, 'hardlink.json'));
  await symlink(sandbox, join(inputs, 'escape'), 'junction');
  for (const path of ['../outside.json', 'escape/outside.json', 'hardlink.json', '/demo.json', 'C:\\outside.json', 'demo.json:stream']) {
    expect((await invoke('validate_document', { document: { kind: 'file', path } })).diagnostics[0].code).toBe('INPUT_PATH');
  }
  for (const [text, code] of [['{', 'INVALID_JSON'], ['{}', 'INVALID_IR'], ['界'.repeat(700_000), 'INPUT_LIMIT']]) {
    expect((await invoke('validate_document', { document: { kind: 'inline', format: 'json', text } })).diagnostics[0].code).toBe(code);
  }
  const malformed = await client.callTool({ name: 'repair_layout', arguments: { document: demo, maxIterations: 11 } });
  expect(malformed.isError).toBe(true);
  const bounded = await connect(50);
  try { expect((await invoke('build_pptx', { document: demo }, bounded)).diagnostics[0].code).toBe('TIMEOUT'); }
  finally { await bounded.close(); }
  expect((await readdir(artifacts)).sort()).toEqual(before.sort());
}, 90_000);

test.skipIf(!process.env.RENDERKIT_TEST_MCP_BROWSER && !process.env.RENDERKIT_CHROMIUM_PATH)('returns a real PNG and measured Chromium audit', async () => {
  const preview = await invoke('export_preview', { document: demo, format: 'png', slideIndex: 2 });
  expect(preview.status, JSON.stringify(preview.diagnostics)).not.toBe('error');
  expect(preview.metrics.auditMethod).toBe('browser+geometry');
  const png = await artifact(preview, 'slide-02.png');
  expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 720]);
}, 65_000);
