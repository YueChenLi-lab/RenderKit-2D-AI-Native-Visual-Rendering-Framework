# RenderKit MCP

RenderKit 使用官方 TypeScript SDK 2.4.0 的 `McpServer.registerTool` 和 `serveStdio`。构建后由 MCP 宿主直接启动 `node dist/packages/mcp/src/index.js`。开发环境可运行 `node --import tsx packages/mcp/src/index.ts`。在注册命令中直接启动 Node，避免 npm 的命令横幅进入 stdout。协议以外的日志写入 stderr。

已验证客户端为 `@modelcontextprotocol/client` 2.4.0，包含自动协商和旧版 `initialize` 两个连接路径。[配置示例](mcp.config.example.json) 使用常见 `mcpServers` 结构，把命令、参数和环境变量映射到宿主的配置格式即可。其他宿主未做端到端验证。[官方 TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)

## 调用

构建后可直接跑仓库内的 SDK 客户端样例：`node examples/mcp-client.mjs artifacts/mcp-demo`。追加 `--png` 生成第二页的 Chromium PNG。

本地文件相对于输入根，路径分隔符使用 `/`。也可提供 `{"kind":"inline","format":"markdown","text":"# Title\n## Section\nText"}`，或给 `format` 传 `json` 并提供 JSON 字符串。

```js
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
const client = new Client({ name: 'local-renderkit', version: '1.0.0' });
await client.connect(new StdioClientTransport({
  command: process.execPath,
  args: ['dist/packages/mcp/src/index.js'],
  env: { RENDERKIT_MCP_INPUT_ROOT: 'examples', RENDERKIT_MCP_OUTPUT_ROOT: 'artifacts/mcp' },
}));
try {
  console.log((await client.listTools()).tools.map(({ name }) => name));
  const result = await client.callTool({ name: 'build_pptx', arguments: {
    document: { kind: 'file', path: 'demo.json' },
  } });
  console.log(result.structuredContent);
} finally { await client.close(); }
```

| 工具 | 附加参数 | 产物 |
| --- | --- | --- |
| `validate_document` | | `planned.json` |
| `build_web` | | `index.html`、静态审计 |
| `build_pptx` | | `deck.pptx`、静态审计 |
| `audit_layout` | `browser?: boolean` | 审计，浏览器模式附 HTML |
| `repair_layout` | `browser?`、`elementId?`、`maxIterations?`（默认 3，上限 10） | 修复 IR、变更历史、HTML、最终审计 |
| `export_preview` | `format?: html \| png`、`slideIndex?`（PNG 页码从 1 开始） | HTML 或带 Chromium 实测的 PNG 与 HTML |

响应同时提供结构化对象和紧凑文本副本。`ok` 表示完成，`issues` 表示产物已生成且仍有错误级审计问题，`error` 表示调用失败并设置 `isError`。参数形状错误、未知工具由 SDK 按协议报告。产物引用含输出根相对路径、媒体类型、字节数和 SHA-256。诊断只给有限摘要，详细审计在 `audit-report.json`，图片和演示文件由宿主按引用读取。

## 本地边界

输入根和输出根分别由宿主环境设置，默认是当前目录的 `examples` 和 `artifacts/mcp`。把根目录交给可信操作者管理，并给每个宿主配置专属输出根。调用方只能给相对输入路径。服务器拒绝路径穿越、链接、非普通文件和超限输入，每次调用只写新建的产物目录。单个文档上限 2 MiB、50 页、每页 40 个块，表格、图表、公式、图像另有细粒度资源上限。单次成功产物上限 48 MiB。服务同一时刻运行一个子进程，默认 45 秒硬超时，宿主可缩短 `RENDERKIT_MCP_TIMEOUT_MS`。输出留存在本地，由宿主管理保留期。

Markdown 里的 HTML 按文本处理，图片只接受嵌入式 PNG/JPEG，浏览器上下文离线。`browser` 和 PNG 需要现有 Chromium，可设置 `RENDERKIT_CHROMIUM_PATH`。安装依赖与准备 Chromium 后，生产运行无需模型密钥。

编译版 PNG 示例已通过 Playwright 配套的 Chromium Headless Shell 验证，可预先运行 `npx playwright install chromium --only-shell`。本机系统浏览器偶发退出超时，宿主会收到结构化 `TIMEOUT`。

## 接口选型

| 入口 | 适用场景 | 调用契约 |
| --- | --- | --- |
| MCP | 已有本地 MCP 宿主，需要发现工具并交换结构化结果 | SDK 协商协议和工具 schema，宿主管理 stdio 进程与本地产物 |
| Function Calling | 应用已掌控模型服务和工具路由 | 应用可复用 `packages/mcp/src/contracts.ts` 的定义映射 tool schema，由自己提供授权、执行和错误处理 |
| CLI | CI、批处理、命令行排错、无模型工作流 | 输入和输出目录由操作者指定，退出码区分成功、审计失败与执行错误 |

模型可以辅助起草 Markdown/IR 或解释审计。确定性引擎负责 schema、布局、原生 PPTX 对象和可复查的修复过程。直接让模型生成最终文件时，应用仍需自行核对内容、格式、可编辑性和可重复性。RenderKit 的几何诊断只覆盖可测的排版条件，事实、证据与设计判断仍需审核。
