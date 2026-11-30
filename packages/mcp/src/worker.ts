import { stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { ZodError } from 'zod';
import { planDocument } from '../../narrative/src/index.js';
import { layoutDeck } from '../../core/src/index.js';
import { auditLayout, type AuditReport } from '../../auditor/src/audit.js';
import { repairDeck } from '../../auditor/src/repair.js';
import { fileEvidence } from '../../cli/src/artifacts.js';
import { failure, inputs, RequestError, type ToolInput, type ToolName, type ToolOutput } from './contracts.js';
import { checkResourceLimits, readDocument } from './workspace.js';

type Job = { tool: ToolName; args: unknown; inputRoot: string; directory: string };

async function run({ tool, args, inputRoot, directory }: Job): Promise<ToolOutput> {
  const started = performance.now();
  const result: ToolOutput = { status: 'ok', artifacts: [], diagnostics: [], metrics: { durationMs: 0 } };
  let outputBytes = 0;
  const htmlPath = join(directory, 'index.html');

  async function add(path: string, mediaType: string) {
    outputBytes += (await stat(path)).size;
    if (outputBytes > 48 * 1024 * 1024) throw new RequestError('OUTPUT_LIMIT', 'Artifacts exceed the 48 MiB per-call limit.');
    const { bytes, sha256 } = await fileEvidence(path);
    result.artifacts.push({ path: `${basename(directory)}/${basename(path)}`, mediaType, bytes, sha256 });
  }
  async function addJson(name: string, data: unknown) {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    await add(path, 'application/json');
  }

  try {
    const input: ToolInput = inputs[tool].parse(args);
    const { text, format } = await readDocument(inputRoot, input.document);
    const planned = planDocument(text, format);
    checkResourceLimits(planned);
    result.metrics.slides = planned.slides.length;
    if (tool === 'validate_document') {
      await addJson('planned.json', planned);
    } else {
      const { maxIterations, elementId } = input;
      if (elementId && !planned.slides.some(slide => slide.blocks.some(block => block.id === elementId))) {
        throw new RequestError('UNKNOWN_ELEMENT', 'The element ID was not found in the document.');
      }
      const repair = tool === 'repair_layout' ? repairDeck(planned, { maxIterations: maxIterations ?? 3, elementId }) : undefined;
      if (repair) checkResourceLimits(repair.deck);
      const layout = layoutDeck(repair?.deck ?? planned);
      const png = tool === 'export_preview' && input.format === 'png';
      const browserAudit = input.browser === true;
      if (png || browserAudit || tool === 'build_web' || tool === 'export_preview' || repair) {
        const { renderDeckHtml } = await import('../../renderer-web/src/index.js');
        await writeFile(htmlPath, renderDeckHtml(layout), { flag: 'wx' });
        await add(htmlPath, 'text/html');
      }
      if (tool === 'build_pptx') {
        const { renderPptx } = await import('../../renderer-pptx/src/index.js');
        const path = join(directory, 'deck.pptx');
        await renderPptx(layout, path);
        await add(path, 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
      }
      let report: AuditReport = repair?.report ?? auditLayout(layout);
      if (png || browserAudit) {
        const slideIndex = input.slideIndex ?? 1;
        if (png && slideIndex > layout.slides.length) throw new RequestError('SLIDE_INDEX', 'The requested slide index is outside the deck.');
        try {
          const { captureBrowser } = await import('../../auditor/src/browser.js');
          const capture = await captureBrowser(htmlPath, directory, { screenshots: png ? { slideIndex } : false });
          report = auditLayout(layout, capture.observations);
          for (const shot of capture.screenshots) await add(shot, 'image/png');
        } catch (error) {
          if (error instanceof RequestError) throw error;
          throw new RequestError('BROWSER_ERROR', 'Chromium measurement failed. Check the installed browser and RENDERKIT_CHROMIUM_PATH.');
        }
      }
      if (repair) {
        for (const issue of report.issues) if (issue.severity === 'error') issue.status = 'manual-review';
        result.metrics.repairIterations = repair.iterations;
        result.metrics.slides = repair.deck.slides.length;
        await addJson('repaired.json', repair.deck);
        await addJson('repair-history.json', { iterations: repair.iterations, changes: repair.changes, history: repair.history });
      }
      await addJson('audit-report.json', report);
      result.status = report.passed ? 'ok' : 'issues';
      result.metrics.auditMethod = report.method;
      result.metrics.defectCount = report.issues.filter(issue => issue.severity === 'error').length;
      result.diagnostics = [...report.issues].sort((a, b) => a.severity.localeCompare(b.severity)).slice(0, 24).map(issue => ({
        code: issue.category, message: issue.description, severity: issue.severity,
        slideId: issue.slideId.slice(0, 200), elementId: issue.elementId.slice(0, 200),
      }));
    }
  } catch (error) {
    if (error instanceof RequestError) return failure(error.code, error.message, started);
    if (error instanceof SyntaxError) return failure('INVALID_JSON', 'The document is not valid JSON.', started);
    if (error instanceof ZodError) {
      const result = failure('INVALID_IR', 'The document failed schema validation.', started);
      for (const issue of error.issues.slice(0, 12)) {
        result.diagnostics.push({ code: issue.code, message: `${issue.path.join('.').slice(0, 160) || 'document'}: ${issue.message.slice(0, 240)}`, severity: 'error' });
      }
      return result;
    }
    return failure('RENDER_ERROR', 'Rendering or artifact validation failed. Check the document and local runtime.', started);
  }
  result.metrics.durationMs = performance.now() - started;
  return result;
}

async function main() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const job = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Job;
  process.stdout.write(JSON.stringify(await run(job)));
}

void main().catch(() => { console.error('RenderKit worker could not complete the request.'); process.exitCode = 1; });
