#!/usr/bin/env node
import { McpServer, type ServerContext } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { failure, inputs, output, tools, type ToolName, type ToolOutput } from './contracts.js';

async function main() {
  const inputRoot = await realpath(resolve(process.env.RENDERKIT_MCP_INPUT_ROOT ?? 'examples'));
  const outputSetting = resolve(process.env.RENDERKIT_MCP_OUTPUT_ROOT ?? 'artifacts/mcp');
  await mkdir(outputSetting, { recursive: true, mode: 0o700 });
  const outputRoot = await realpath(outputSetting);
  if (!(await stat(inputRoot)).isDirectory()) throw new Error('The configured MCP input root must be a directory.');
  const configuredTimeout = Number(process.env.RENDERKIT_MCP_TIMEOUT_MS ?? 45_000);
  if (!Number.isInteger(configuredTimeout) || configuredTimeout < 50 || configuredTimeout > 45_000) throw new Error('MCP timeout must be an integer from 50 to 45000 milliseconds.');
  const workerPath = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './worker.ts' : './worker.js', import.meta.url));
  let running = false;

  async function execute(tool: ToolName, args: unknown, signal: AbortSignal): Promise<ToolOutput> {
    const started = performance.now();
    if (running) return failure('BUSY', 'One render is already running. Retry after it completes.', started);
    running = true;
    let directory: string | undefined;
    let keepArtifacts = false;
    try {
      directory = await mkdtemp(join(outputRoot, 'call-'));
      if (signal.aborted) return failure('CANCELLED', 'The render was cancelled.', started);
      const result = await new Promise<ToolOutput>(done => {
        const worker = spawn(process.execPath, [...process.execArgv, '--max-old-space-size=384', workerPath], {
          stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
        });
        let reply = '';
        let timedOut = false;
        const timeout = setTimeout(() => { timedOut = true; worker.kill('SIGKILL'); }, configuredTimeout);
        const cancel = () => worker.kill('SIGKILL');
        signal.addEventListener('abort', cancel, { once: true });
        worker.stdout.setEncoding('utf8').on('data', (chunk: string) => {
          reply += chunk;
          if (reply.length > 128 * 1024) worker.kill('SIGKILL');
        });
        worker.once('error', () => worker.kill('SIGKILL'));
        worker.stdin.on('error', () => worker.kill('SIGKILL'));
        worker.once('close', code => {
          clearTimeout(timeout);
          signal.removeEventListener('abort', cancel);
          let response: ToolOutput | undefined;
          if (code === 0) {
            try { response = output.parse(JSON.parse(reply)); } catch { /* Return the worker error envelope. */ }
          }
          done(signal.aborted ? failure('CANCELLED', 'The render was cancelled.', started)
            : timedOut ? failure('TIMEOUT', 'The render worker exceeded its time limit.', started)
            : response ?? failure('WORKER_FAILED', 'The render worker exited without a valid response.', started));
        });
        worker.stdin.end(JSON.stringify({ tool, args, inputRoot, directory }));
      });
      result.metrics.durationMs = performance.now() - started;
      keepArtifacts = result.status !== 'error';
      return result;
    } catch {
      return failure('WORKSPACE_ERROR', 'The configured MCP output workspace could not be used.', started);
    } finally {
      if (directory && !keepArtifacts) await rm(directory, { recursive: true, force: true }).catch(() => console.error('MCP could not clean a failed call directory.'));
      running = false;
    }
  }

  await serveStdio(() => {
    const server = new McpServer({ name: 'renderkit-2d', version: '0.1.0' });
    for (const tool of Object.keys(tools) as ToolName[]) {
      server.registerTool(tool, { description: tools[tool], inputSchema: inputs[tool], outputSchema: output }, async (args: unknown, context: ServerContext) => {
        const result = await execute(tool, args, context.mcpReq.signal);
        return { structuredContent: result, content: [{ type: 'text' as const, text: JSON.stringify(result) }], isError: result.status === 'error' };
      });
    }
    return server;
  }, { transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 10 * 1024 * 1024 }), onerror: error => console.error(error.message) });
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'MCP server initialization failed.');
  process.exitCode = 1;
});
