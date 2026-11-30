import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { IncrementalCompiler } from '../packages/cache/src/compiler.js';
import { cacheFolder, contentHash, RenderCache } from '../packages/cache/src/index.js';
import { officeSemanticHashes } from '../packages/renderer-pptx/src/evidence.js';
import { fixture } from './fixtures.js';

let root: string;
let directory: string;
beforeEach(async () => {
  await mkdir('.cache', { recursive: true });
  root = await mkdtemp(resolve('.cache/test-cache-'));
  directory = join(root, 'isolated-cache');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const hits = (compiler: IncrementalCompiler, stage: string) => compiler.cache!.events.filter(event => event.stage === stage && event.state === 'hit').length;
const reasons = (compiler: IncrementalCompiler, stage: string) => compiler.cache!.events.filter(event => event.stage === stage).map(event => event.reason);

test('cold and warm outputs match the uncached build, including native chart workbooks', async () => {
  const deck = fixture();
  const reports = [];
  const full = new IncrementalCompiler();
  const reference = full.layout(deck);
  const expected = join(root, 'full.pptx');
  await full.pptx(reference, expected);
  expect(await readdir(root)).toEqual(['full.pptx']);
  const fullHashes = await officeSemanticHashes(await readFile(expected));
  for (const scenario of ['cold', 'warm']) {
    const compiler = new IncrementalCompiler(directory);
    const layout = compiler.layout(deck);
    expect(layout).toEqual(reference);
    expect(compiler.html(layout)).toBe(full.html(reference));
    const { generatedAt: _timestamp, ...audit } = compiler.audit(layout);
    reports.push(audit);
    const pptx = join(root, `${scenario}.pptx`);
    await compiler.pptx(layout, pptx);
    expect(await officeSemanticHashes(await readFile(pptx))).toEqual(fullHashes);
    expect(hits(compiler, 'layout')).toBe(scenario === 'cold' ? 0 : deck.slides.length);
    expect(hits(compiler, 'html')).toBe(scenario === 'cold' ? 0 : deck.slides.length);
    expect(hits(compiler, 'audit')).toBe(scenario === 'cold' ? 0 : deck.slides.length);
  }
  const { generatedAt: _timestamp, ...audit } = full.audit(reference);
  expect(reports).toEqual([audit, audit]);
});

test('one slide edit reuses unaffected pages while theme, pagination, resources and audit options invalidate affected entries', () => {
  const original = fixture();
  const initial = new IncrementalCompiler(directory);
  const old = initial.layout(original);
  initial.html(old);
  initial.audit(old);
  const edited = structuredClone(original);
  edited.slides[0].keyMessage += ' This page changed.';
  const next = new IncrementalCompiler(directory);
  const layout = next.layout(edited);
  next.html(layout);
  next.audit(layout);
  for (const stage of ['layout', 'html', 'audit']) expect(hits(next, stage)).toBe(edited.slides.length - 1);
  expect(reasons(next, 'layout')).toContain('changed:slide');

  const options = new IncrementalCompiler(directory);
  options.audit(options.layout(edited), undefined, { overlapTolerance: 200 });
  expect(reasons(options, 'audit')).toEqual(edited.slides.map(() => 'changed:options'));
  const measured = new IncrementalCompiler(directory);
  measured.audit(measured.layout(edited), []);
  expect(reasons(measured, 'audit')).toEqual(['live-browser-observations']);

  const withImage = edited.slides.flatMap(slide => slide.blocks).find(block => block.type === 'image')!;
  if (withImage.type !== 'image') throw new Error('Fixture requires an image');
  withImage.src += '=';
  const resources = new IncrementalCompiler(directory);
  resources.layout(edited);
  expect(reasons(resources, 'layout')).toContain('changed:slide,resources');
  const theme = new IncrementalCompiler(directory);
  edited.theme = 'tech-dashboard';
  theme.layout(edited);
  expect(reasons(theme, 'layout')).toEqual(edited.slides.map(() => 'changed:theme'));
  const reorder = new IncrementalCompiler(directory);
  edited.slides.reverse();
  expect(reorder.layout(edited)).toEqual(new IncrementalCompiler().layout(edited));
  expect(reasons(reorder, 'layout')).toEqual(edited.slides.map(() => 'changed:pagination'));
});

test('corrupt cache entries recover and cleanup stays in the isolated namespace', async () => {
  const original = fixture();
  new IncrementalCompiler(directory).layout(original);
  const store = join(directory, cacheFolder, 'layout');
  const record = (await readdir(store))[0];
  await writeFile(join(store, record), '{"key":"interrupted');
  const restored = new IncrementalCompiler(directory);
  expect(restored.layout(original)).toEqual(new IncrementalCompiler().layout(original));
  expect(reasons(restored, 'layout')).toContain('corrupt-or-unreadable');
  const fresh = new IncrementalCompiler(directory);
  fresh.layout(original);
  expect(hits(fresh, 'layout')).toBe(original.slides.length);
  await writeFile(join(directory, 'unrelated.txt'), 'retained');
  RenderCache.clear(directory);
  expect(await readdir(directory)).toEqual(['unrelated.txt']);
  expect(contentHash({ a: 1, b: 2 })).toBe(contentHash({ b: 2, a: 1 }));
  expect(contentHash({ a: -0 })).not.toBe(contentHash({ a: 0 }));
});

test('an auxiliary ID collision updates a cached earlier page and unknown formula dependencies use the full PPTX path', async () => {
  const deck = fixture();
  new IncrementalCompiler(directory).layout(deck);
  const later = deck.slides.at(-1)!;
  const blockId = `${deck.slides[0].id}::title`;
  later.blocks.push({ id: blockId, type: 'text', text: 'A stable input ID', required: true });
  const formula = deck.slides.flatMap(slide => slide.blocks).find(block => block.type === 'formula')!;
  if (formula.type === 'formula') formula.latex = '\\sin(x)';
  const compiler = new IncrementalCompiler(directory);
  const result = compiler.layout(deck);
  expect(result.slides[0].elements[0].id).toBe(blockId + ':auto');
  expect(result).toEqual(new IncrementalCompiler().layout(deck));
  expect(reasons(compiler, 'layout')[0]).toContain('auxiliaryIds');
  await compiler.pptx(result, join(root, 'fallback.pptx'));
  expect(reasons(compiler, 'pptx-formula')).toEqual(['unknown-formula-dependencies']);
});
