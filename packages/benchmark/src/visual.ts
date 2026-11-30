import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { cpus } from 'node:os';
import { Command } from 'commander';
import { layoutDeck } from '../../core/src/index.js';
import { parseDeck, type Deck } from '../../schema/src/index.js';
import { renderDeckHtml } from '../../renderer-web/src/index.js';
import { renderPptx } from '../../renderer-pptx/src/index.js';
import { auditLayout, type AuditReport } from '../../auditor/src/audit.js';
import { captureBrowser, launchAuditBrowser } from '../../auditor/src/browser.js';
import { repairDeck } from '../../auditor/src/repair.js';
import { cases, type EvalCase } from './cases.js';
import { checkArtifacts, retainedFields } from './semantics.js';

const variants = ['raw', 'baseline', 'current'] as const;
type Variant = (typeof variants)[number];
type Method = 'static' | 'chromium';
type Defects = { keys: string[]; hit: number; missed: number; extra: number; cleanCase: boolean; heuristicScore: number };
type Retention = ReturnType<typeof retainedFields>;

interface Evaluation {
  case_id: string;
  variant: Variant;
  schemaAccepted: boolean;
  schemaExpected: boolean;
  repairability: EvalCase['repairability'];
  expectedDefects: string[];
  mustPreserve: EvalCase['mustPreserve'];
  iterations?: number;
  repairMs?: number;
  webMs?: number;
  pptxMs?: number;
  static?: Defects;
  chromium?: Defects;
  retention?: Retention;
  artifact?: Awaited<ReturnType<typeof checkArtifacts>>;
  failure?: string;
}

const baselineCommit = '45afe9703f32f75e46b5d775d0b3cb9c7cc27b06';
const command = new Command().option('--browser', 'run real Chromium DOM checks and save representative PNGs').option('--out <directory>', 'report output directory', 'artifacts/benchmark/visual');
const defectKey = ({ elementId, category }: { elementId: string; category: string }) => `${elementId}/${category}`;
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

function compare(report: AuditReport, expected: string[]): Defects {
  const keys = [...new Set(report.issues.filter(issue => issue.severity === 'error').map(defectKey))].sort();
  return { keys, hit: expected.filter(key => keys.includes(key)).length, missed: expected.filter(key => !keys.includes(key)).length,
    extra: keys.filter(key => !expected.includes(key)).length, cleanCase: keys.length === 0, heuristicScore: report.score };
}

function percentile(values: number[], quantile: number): number | null {
  if (!values.length) return null;
  return Number([...values].sort((a, b) => a - b)[Math.ceil(values.length * quantile) - 1].toFixed(2));
}

const ratio = (numerator: number, denominator: number) => denominator ? Number((numerator / denominator).toFixed(4)) : null;
function summarize(rows: Evaluation[], method: Method) {
  return Object.fromEntries(variants.map(variant => {
    const available = rows.filter(row => row.variant === variant && row[method]);
    const defective = available.filter(row => row.expectedDefects.length);
    const clean = available.filter(row => row.repairability === 'clean');
    const repairable = available.filter(row => row.repairability === 'repairable');
    const genuine = available.reduce((sum, row) => sum + row.expectedDefects.length, 0);
    const hit = available.reduce((sum, row) => sum + row[method]!.hit, 0);
    const success = repairable.filter(row => row[method]!.cleanCase && row.retention?.content.retained === row.retention?.content.total && row.artifact?.semanticPassed).length;
    const retention = Object.fromEntries((['content', 'numbers', 'formulas'] as const).map(key => [key, ratio(available.reduce((n, row) => n + (row.retention?.[key].retained ?? 0), 0), available.reduce((n, row) => n + (row.retention?.[key].total ?? 0), 0))]));
    return [variant, { cases: available.length, annotatedDefects: genuine, detectedAnnotatedDefects: hit,
      detectionRate: ratio(hit, genuine), cleanCases: clean.length, falsePositiveRate: ratio(clean.filter(row => !row[method]!.cleanCase).length, clean.length),
      unexpectedDefectLabels: available.reduce((sum, row) => sum + row[method]!.extra, 0), repairableCases: repairable.length, successfulRepairs: success,
      repairSuccessRate: ratio(success, repairable.length), residualDefectCaseRate: ratio(defective.filter(row => !row[method]!.cleanCase).length, defective.length),
      remainingReportedDefects: available.reduce((sum, row) => sum + row[method]!.keys.length, 0),
      averageRepairRounds: ratio(defective.reduce((sum, row) => sum + (row.iterations ?? 0), 0), defective.length), retention,
      webP50Ms: percentile(available.map(row => row.webMs!), 0.5), webP95Ms: percentile(available.map(row => row.webMs!), 0.95),
      pptxP50Ms: percentile(available.map(row => row.pptxMs!), 0.5), pptxP95Ms: percentile(available.map(row => row.pptxMs!), 0.95),
    }];
  }));
}

function csv(rows: Evaluation[]) {
  const header = ['case_id', 'variant', 'schemaAccepted', 'schemaExpected', 'repairability', 'expectedDefects', 'mustPreserve', 'iterations', 'repairMs',
    'webMs', 'pptxMs', 'staticDefects', 'chromiumDefects', 'retention', 'pptxStructure', 'semanticCheck', 'semanticFailures', 'failure'];
  const cell = (value: unknown) => '"' + (value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)).replaceAll('"', '""') + '"';
  return [header.join(','), ...rows.map(row => [row.case_id, row.variant, row.schemaAccepted, row.schemaExpected, row.repairability,
    row.expectedDefects, row.mustPreserve, row.iterations, row.repairMs, row.webMs, row.pptxMs, row.static?.keys, row.chromium?.keys, row.retention,
    row.artifact?.structurePassed, row.artifact?.semanticPassed, row.artifact?.failures, row.failure].map(cell).join(','))].join('\n') + '\n';
}

async function run() {
  const options = command.parse().opts<{ browser?: boolean; out: string }>();
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });
  const scratch = await mkdtemp(join(out, '.run-'));
  const rows: Evaluation[] = [];
  const failures: string[] = [];
  let browser: Awaited<ReturnType<typeof launchAuditBrowser>> | undefined;
  try {
    if (options.browser) browser = await launchAuditBrowser();
    for (const spec of cases) {
      let original: Deck | undefined;
      let schemaError: string | undefined;
      try { original = parseDeck(spec.input); } catch (error) { schemaError = error instanceof Error ? error.message : String(error); }
      if (Boolean(original) !== spec.schemaAccepted) failures.push(`${spec.case_id}: schema label mismatch`);
      const browserResults = new Map<string, AuditReport>();
      for (const variant of variants) {
        const expected = spec.expectedDefects.map(defectKey);
        const row: Evaluation = { case_id: spec.case_id, variant, schemaAccepted: Boolean(original), schemaExpected: spec.schemaAccepted,
          repairability: spec.repairability, expectedDefects: expected, mustPreserve: spec.mustPreserve };
        rows.push(row);
        if (!original) { row.failure = schemaError; continue; }
        const evidence = spec.evidence ? join(out, 'evidence', spec.case_id, variant) : undefined;
        try {
          const startRepair = performance.now();
          const repair = variant === 'raw' ? undefined : repairDeck(original, { strategy: variant, maxIterations: 3 });
          row.repairMs = performance.now() - startRepair;
          row.iterations = repair?.iterations ?? 0;
          const deck = repair?.deck ?? original;
          const layout = layoutDeck(deck);
          const geometry = auditLayout(layout);
          row.static = compare(geometry, expected);
          row.retention = retainedFields(spec, original, deck);
          if (row.retention.content.retained !== row.retention.content.total) failures.push(`${spec.case_id}/${variant}: retained fields changed`);
          const startWeb = performance.now();
          const html = renderDeckHtml(layout);
          row.webMs = performance.now() - startWeb;
          const pptx = join(scratch, 'deck.pptx');
          const startPptx = performance.now();
          await renderPptx(layout, pptx);
          row.pptxMs = performance.now() - startPptx;
          row.artifact = await checkArtifacts(deck, html, await readFile(pptx));
          if (!row.artifact.semanticPassed) failures.push(`${spec.case_id}/${variant}: ${row.artifact.failures.join(', ')}`);
          let measured: AuditReport | undefined;
          if (browser) {
            measured = browserResults.get(html);
            if (!measured || evidence) {
              const path = join(scratch, 'index.html');
              await writeFile(path, html);
              const { observations } = await captureBrowser(path, evidence ?? scratch, { browser, screenshots: evidence ? { slideIndex: 1 } : false });
              measured = auditLayout(layout, observations);
              browserResults.set(html, measured);
            }
            row.chromium = compare(measured, expected);
          }
          if (variant === 'current' && spec.repairability === 'repairable' && (!row.static.cleanCase || row.chromium?.cleanCase === false)) {
            failures.push(`${spec.case_id}: expected the bounded repair to clear reported defects`);
          }
          if (variant === 'current' && spec.repairability === 'manual') {
            const applicable = expected.filter(key => !key.endsWith('/image-distortion') || browser);
            const report = measured ?? repair?.report;
            if (applicable.some(key => !report?.issues.some(issue => defectKey(issue) === key))) failures.push(`${spec.case_id}: missing manual defect`);
            if (repair?.report.issues.some(issue => issue.severity === 'error' && issue.status !== 'manual-review')) failures.push(`${spec.case_id}: missing manual-review status`);
          }
          if (evidence) {
            await mkdir(evidence, { recursive: true });
            await writeFile(join(evidence, 'audit.json'), json({ geometry, chromium: measured, changes: repair?.changes ?? [] }));
          }
        } catch (error) {
          row.failure = error instanceof Error ? error.message : String(error);
          failures.push(`${spec.case_id}/${variant}: ${row.failure}`);
        }
      }
    }
  } finally {
    await browser?.close();
    await rm(scratch, { recursive: true, force: true });
  }
  const accepted = rows.filter(row => row.variant === 'raw' && row.schemaAccepted).length;
  const report = {
    version: 1, baselineCommit, environment: { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model, chromium: browser?.version() ?? null },
    schema: { cases: cases.length, accepted, acceptanceRate: ratio(accepted, cases.length), expectedRejected: cases.filter(spec => !spec.schemaAccepted).length },
    static: summarize(rows, 'static'), chromium: browser ? summarize(rows, 'chromium') : null, failures, rows,
  };
  const lines = ['# RenderKit Visual Benchmark', '', `Node ${report.environment.node} · ${report.environment.platform}/${report.environment.arch} · ${report.environment.cpu ?? 'unknown CPU'}`,
    `Chromium ${report.environment.chromium ?? 'not run'}. Baseline repair ${baselineCommit}.`, '',
    `Schema accepted ${accepted}/${cases.length}. The ${report.schema.expectedRejected} labelled invalid cases were expected to be rejected.`, ''];
  for (const [name, summary] of [['Static geometry', report.static], ['Chromium DOM + geometry', report.chromium]] as const) {
    if (!summary) continue;
    lines.push(`## ${name}`, '', '| Variant | Annotated defects detected | Clean-case false positives | Repair success | Residual cases | Mean rounds | Web P50 / P95 ms | PPTX P50 / P95 ms |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const variant of variants) {
      const row = summary[variant];
      lines.push(`| ${variant} | ${row.detectedAnnotatedDefects}/${row.annotatedDefects} | ${row.falsePositiveRate} | ${row.successfulRepairs}/${row.repairableCases} | ${row.residualDefectCaseRate} | ${row.averageRepairRounds} | ${row.webP50Ms} / ${row.webP95Ms} | ${row.pptxP50Ms} / ${row.pptxP95Ms} |`);
    }
    lines.push('', 'IR retention (content / numeric values / formula source)', ...variants.map(variant => `- ${variant}: ${Object.values(summary[variant].retention).join(' / ')}`), '');
  }
  lines.push('The manually labelled defects are fixed inputs. Detection is exact by stable element ID and category. False positives are the share of labelled clean cases receiving at least one error.',
    'Repair success requires a labelled repairable case to have no error, full IR retention and a passing Web/PPTX semantic check. Residual rate counts reported errors on labelled defective cases. It depends on detector coverage.',
    'IR checks include stable block IDs, supplied values, formula source, notes and provenance. PPTX checks cover ZIP/XML and native editable object structures. Target Office rendering was not performed.',
    'Heuristic quality scores remain in per-case results. They do not establish content accuracy.', '',
    `Acceptance failures: ${failures.length}. Detailed results are in results.json, results.csv and evidence/.`, ...failures.map(failure => `- ${failure}`), '');
  await writeFile(join(out, 'results.json'), json(report));
  await writeFile(join(out, 'results.csv'), csv(rows));
  await writeFile(join(out, 'REPORT.md'), lines.join('\n'));
  console.log(`Visual benchmark: ${cases.length} cases, ${failures.length} acceptance failures. ${out}`);
  if (failures.length) process.exitCode = 1;
}

void run().catch(error => { console.error(error); process.exitCode = 1; });
