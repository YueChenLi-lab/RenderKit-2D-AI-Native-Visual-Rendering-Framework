import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Command } from 'commander';
import { IncrementalCompiler } from '../../cache/src/compiler.js';
import { contentHash, sha256 } from '../../cache/src/index.js';
import { officeSemanticHashes } from '../../renderer-pptx/src/evidence.js';
import { parseDeck } from '../../schema/src/index.js';

const execute = promisify(execFile);
const scenarios = ['full', 'cold', 'warm', 'full-edited', 'single-page-edit'] as const;
type Scenario = (typeof scenarios)[number];
const pageCounts = [10, 30, 50];
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2QAAAAASUVORK5CYII=';

function dataset(pages: number, edited: boolean) {
  return parseDeck({ id: `cache-${pages}`, title: `Cache throughput input ${pages}`, slides: Array.from({ length: pages }, (_, index) => {
    const id = `page-${index + 1}`;
    const revision = edited && index === Math.floor(pages / 2) ? 2 : 1;
    return { id, title: `Measurement batch ${index + 1}`, type: 'two-column', keyMessage: `Fixed calibration revision ${revision}`, blocks: [
      { id: `${id}-text`, type: 'text', text: `Batch ${index + 1} preserved the original sample. Revision ${revision}.` },
      { id: `${id}-math`, type: 'formula', latex: `\\frac{${index + 1}}{8} + x^{${revision + 1}}`, caption: 'Calibration expression' },
      index % 5 === 0 ? { id: `${id}-data`, type: 'chart', chartType: 'bar', labels: ['Low', 'Mid', 'High'], series: [{ name: 'Reference', values: [-0.125, 0, index + 1.375] }] }
        : { id: `${id}-image`, type: 'image', src: image, alt: 'Fixed calibration tile', naturalWidth: 1, naturalHeight: 1 },
    ] };
  }) });
}

async function worker(input: string, output: string, cacheDirectory?: string) {
  const source: unknown = JSON.parse(await readFile(input, 'utf8'));
  const started = performance.now();
  const cpu = process.cpuUsage();
  const compiler = new IncrementalCompiler(cacheDirectory);
  const layout = compiler.layout(parseDeck(source));
  const layoutMs = performance.now() - started;
  const webStart = performance.now();
  const html = compiler.html(layout);
  await writeFile(join(output, 'index.html'), html);
  const webMs = performance.now() - webStart;
  const pptxStart = performance.now();
  const pptx = join(output, 'deck.pptx');
  await compiler.pptx(layout, pptx);
  const pptxMs = performance.now() - pptxStart;
  const auditStart = performance.now();
  const { generatedAt: _time, ...audit } = compiler.audit(layout);
  const auditMs = performance.now() - auditStart;
  const elapsedMs = performance.now() - started;
  const usage = process.cpuUsage(cpu);
  const peakRssKiB = process.resourceUsage().maxRSS || null;
  return {
    elapsedMs, layoutMs, webMs, pptxMs, auditMs, cpuMs: (usage.user + usage.system) / 1000, peakRssKiB,
    cache: compiler.cache?.stats() ?? null,
    semantic: { layout: contentHash(layout), html: sha256(html), pptx: contentHash(await officeSemanticHashes(await readFile(pptx))), audit: contentHash(audit) },
  };
}

type Sample = Awaited<ReturnType<typeof worker>>;
type Row = Sample & { pages: number; repeat: number; scenario: Scenario; matchesFull: boolean };
const percentile = (values: number[], index: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * index) - 1];
const display = (value: number | null) => value == null ? 'n/a' : value.toFixed(1);

async function benchmark() {
  const options = new Command().option('--out <directory>', 'report directory', 'artifacts/benchmark/cache')
    .option('--repeats <count>', 'number of independent runs per group', '3').parse().opts<{ out: string; repeats: string }>();
  const repeats = Number(options.repeats);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('--repeats must be an integer from 1 to 10');
  const out = resolve(options.out);
  await mkdir(out, { recursive: true });
  const scratch = await mkdtemp(join(out, '.run-'));
  const rows: Row[] = [];
  const failures: string[] = [];
  const source = fileURLToPath(import.meta.url);
  try {
    for (const pages of pageCounts) for (let repeat = 1; repeat <= repeats; repeat++) {
      const group = join(scratch, `${pages}-${repeat}`);
      await mkdir(group);
      const input = join(group, 'input.json'), edited = join(group, 'edited.json');
      const directory = join(group, 'cache');
      await writeFile(input, JSON.stringify(dataset(pages, false)));
      await writeFile(edited, JSON.stringify(dataset(pages, true)));
      const results = new Map<Scenario, Sample>();
      for (const scenario of scenarios) {
        const variant = scenario === 'full-edited' || scenario === 'single-page-edit' ? edited : input;
        const cached = scenario === 'cold' || scenario === 'warm' || scenario === 'single-page-edit';
        const output = join(group, scenario);
        await mkdir(output);
        const { stdout } = await execute(process.execPath, [...process.execArgv, source, '--worker', variant, output, ...(cached ? [directory] : [])], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 });
        const result = JSON.parse(stdout) as Sample;
        results.set(scenario, result);
        const control = results.get(variant === edited ? 'full-edited' : 'full')!;
        const matchesFull = JSON.stringify(result.semantic) === JSON.stringify(control.semantic);
        rows.push({ pages, repeat, scenario, ...result, matchesFull });
        if (!matchesFull) failures.push(`${pages}/${repeat}/${scenario}: semantic mismatch`);
        if (scenario === 'warm' || scenario === 'single-page-edit') {
          const expectedHits = scenario === 'warm' ? pages : pages - 1;
          for (const stage of ['layout', 'html', 'audit']) {
            const hits = result.cache?.events.filter(event => event.stage === stage && event.state === 'hit').length;
            if (hits !== expectedHits) failures.push(`${pages}/${repeat}/${scenario}/${stage}: ${hits} hits, expected ${expectedHits}`);
          }
        }
      }
      console.log(`Cache benchmark: ${pages} pages, repeat ${repeat}/${repeats}`);
      await rm(group, { recursive: true, force: true });
    }
  } finally { await rm(scratch, { recursive: true, force: true }); }
  const environment = { node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model ?? 'unknown' };
  const summary = pageCounts.flatMap(pages => scenarios.map(scenario => {
    const entries = rows.filter(row => row.pages === pages && row.scenario === scenario);
    const hits = entries.reduce((n, row) => n + (row.cache?.hits ?? 0), 0);
    const misses = entries.reduce((n, row) => n + (row.cache?.misses ?? 0), 0);
    const peak = entries.flatMap(row => row.peakRssKiB === null ? [] : [row.peakRssKiB]);
    return { pages, scenario, elapsedP50Ms: percentile(entries.map(row => row.elapsedMs), 0.5), elapsedP95Ms: percentile(entries.map(row => row.elapsedMs), 0.95),
      cpuP50Ms: percentile(entries.map(row => row.cpuMs), 0.5), peakRssMiB: peak.length ? Math.max(...peak) / 1024 : null,
      cacheHitRate: hits + misses ? hits / (hits + misses) : null, matched: entries.every(row => row.matchesFull) };
  }));
  const lines = ['# RenderKit Incremental Cache Benchmark', '', `Node ${environment.node} · ${environment.platform}/${environment.arch} · ${environment.cpu} · ${repeats} run(s) per group`, '',
    '| Pages | Scenario | Wall P50 / P95 ms | CPU P50 ms | Peak RSS MiB | Hit rate | Matches uncached |', '| --- | --- | --- | --- | --- | --- | --- |',
    ...summary.map(row => `| ${row.pages} | ${row.scenario} | ${display(row.elapsedP50Ms)} / ${display(row.elapsedP95Ms)} | ${display(row.cpuP50Ms)} | ${display(row.peakRssMiB)} | ${row.cacheHitRate === null ? 'n/a' : display(row.cacheHitRate * 100) + '%'} | ${row.matched ? 'yes' : 'no'} |`), '',
    'Each sample uses a fresh Node process. Wall time includes validation, cache initialization, layout, Web/PPTX output and static audit. Input loading, hash comparisons and process startup are outside wall/CPU measurements. Peak RSS is the process high-water mark at the end of compilation.',
    'HTML bytes, normalized layout and audit data are compared. For PPTX and embedded workbooks, all decompressed entries are hashed. ZIP headers, core-property timestamps and generated chart/workbook part names with their corresponding references may differ. The PPTX package is always regenerated.',
    'The hit rate includes page and asset cache events. Cold groups may hit a resource already encountered within the same build. Browser audit, target Office rendering and operating-system cache eviction are outside this benchmark.', '',
    `Acceptance failures: ${failures.length}.`, ...failures.map(failure => `- ${failure}`), ''];
  await writeFile(join(out, 'results.json'), JSON.stringify({ version: 1, environment, repeats, summary, failures, rows }, null, 2) + '\n');
  await writeFile(join(out, 'REPORT.md'), lines.join('\n'));
  const keys = ['pages', 'repeat', 'scenario', 'elapsedMs', 'layoutMs', 'webMs', 'pptxMs', 'auditMs', 'cpuMs', 'peakRssKiB', 'hits', 'misses', 'hitRate', 'matchesFull'];
  const linesCsv = rows.map(row => [row.pages, row.repeat, row.scenario, row.elapsedMs, row.layoutMs, row.webMs, row.pptxMs, row.auditMs,
    row.cpuMs, row.peakRssKiB, row.cache?.hits, row.cache?.misses, row.cache?.hitRate, row.matchesFull].join(','));
  await writeFile(join(out, 'results.csv'), [keys.join(','), ...linesCsv, ''].join('\n'));
  if (failures.length) process.exitCode = 1;
}

const args = process.argv.slice(2);
void (args[0] === '--worker' ? worker(args[1], args[2], args[3]).then(result => console.log(JSON.stringify(result))) : benchmark())
  .catch(error => { console.error(error); process.exitCode = 1; });
