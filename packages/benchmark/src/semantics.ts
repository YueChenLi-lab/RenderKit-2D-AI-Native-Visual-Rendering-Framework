import { isDeepStrictEqual } from 'node:util';
import JSZip from 'jszip';
import type { Block, Deck } from '../../schema/src/index.js';
import { parseOfficeXml, validatePptxPackage } from '../../renderer-pptx/src/evidence.js';
import type { EvalCase } from './cases.js';

interface Count { retained: number; total: number }
const count = (checks: boolean[]): Count => ({ retained: checks.filter(Boolean).length, total: checks.length });

export function retainedFields(spec: EvalCase, original: Deck, candidate: Deck) {
  const before = original.slides.flatMap(slide => slide.blocks);
  const after = candidate.slides.flatMap(slide => slide.blocks);
  const content: boolean[] = [], numbers: boolean[] = [], formulas: boolean[] = [];
  for (const item of spec.mustPreserve) {
    const originalBlock = before.find(block => block.id === item.blockId)!;
    const actual = after.find(block => block.id === item.blockId);
    for (const field of item.fields) {
      const expected = Reflect.get(originalBlock, field);
      const same = Boolean(actual && isDeepStrictEqual(expected, Reflect.get(actual, field)));
      content.push(same);
      if (originalBlock.type === 'formula' && field === 'latex') formulas.push(same);
      if (originalBlock.type === 'chart' && field === 'series' || originalBlock.type === 'table' && field === 'rows') {
        const values = (value: unknown): number[] => Array.isArray(value) ? value.flatMap(values)
          : typeof value === 'number' ? [value] : typeof value === 'object' && value !== null && 'values' in value ? values(value.values) : [];
        const expectedNumbers = values(expected), observedNumbers = values(actual ? Reflect.get(actual, field) : undefined);
        numbers.push(...expectedNumbers.map((value, index) => Object.is(value, observedNumbers[index])));
      }
    }
  }
  for (const slide of original.slides) {
    const retainedSlide = candidate.slides.find(item => item.id === slide.id);
    content.push(Boolean(retainedSlide && ['title', 'keyMessage', 'sources', 'contract', 'speakerNotes'].every(field =>
      isDeepStrictEqual(Reflect.get(retainedSlide, field), Reflect.get(slide, field)))));
    const expected = new Set(slide.constraints.preserve);
    const individuallyPreserved = candidate.slides.flatMap(item => item.constraints.preserve);
    for (const id of expected) content.push(individuallyPreserved.includes(id));
  }
  content.push(after.length === before.length && after.every(block => before.some(item => item.id === block.id)));
  return { content: count(content), numbers: count(numbers), formulas: count(formulas) };
}

type Xml = ReturnType<typeof parseOfficeXml>;
type ElementContainer = Pick<Xml, 'getElementsByTagName'>;
const tags = (xml: ElementContainer, tag: string) => Array.from(xml.getElementsByTagName(tag));
const texts = (xml: ElementContainer, tag: string) => tags(xml, tag).map(node => node.textContent ?? '');

async function matchesWorkbook(archive: Buffer, block: Extract<Block, { type: 'chart' }>) {
  const zip = await JSZip.loadAsync(archive, { checkCRC32: true });
  const strings = zip.file('xl/sharedStrings.xml'), sheet = zip.file('xl/worksheets/sheet1.xml');
  if (!strings || !sheet) return false;
  const shared = tags(parseOfficeXml(await strings.async('string'), strings.name), 'si').map(item => texts(item, 't').join(''));
  const rows = tags(parseOfficeXml(await sheet.async('string'), sheet.name), 'row').map(row => tags(row, 'c').map(cell => {
    const value = texts(cell, 'v')[0];
    return cell.getAttribute('t') === 's' ? shared[Number(value)] : value?.trim() ? Number(value) : undefined;
  }));
  const scatter = block.chartType === 'scatter';
  const expected = [[scatter ? 'Sample position (1-based)' : '', ...block.series.map(series => series.name)],
    ...block.labels.map((label, index) => [scatter ? index + 1 : label, ...block.series.map(series => series.values[index])])];
  return isDeepStrictEqual(rows, expected);
}

export async function checkArtifacts(deck: Deck, html: string, pptx: Buffer) {
  const zip = await validatePptxPackage(pptx);
  const body = html.slice(html.indexOf('<main '), html.lastIndexOf('</main>') + 7);
  const web = parseOfficeXml(body, 'generated HTML body');
  const elements = tags(web, 'div').filter(node => node.hasAttribute('data-element-id'));
  const slideNames = Object.keys(zip.files).filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  const chartNames = Object.keys(zip.files).filter(name => /^ppt\/charts\/chart\d+\.xml$/.test(name)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const chartParts = await Promise.all(chartNames.map(async name => parseOfficeXml(await zip.file(name)!.async('string'), name)));
  const worksheets = Object.keys(zip.files).filter(name => /ppt\/embeddings\/.+\.xlsx$/.test(name));
  const failures: string[] = [];
  const check = (result: boolean, label: string) => { if (!result) failures.push(label); };
  check(slideNames.length === deck.slides.length && tags(web, 'section').length === deck.slides.length, 'slide-count');
  let chartIndex = 0;
  for (const [index, slide] of deck.slides.entries()) {
    const slideName = `ppt/slides/slide${index + 1}.xml`;
    const part = zip.file(slideName);
    if (!part) continue;
    const xml = parseOfficeXml(await part.async('string'), slideName);
    const native = (id: string, tag: string) => tags(xml, tag).find(node => tags(node, 'p:cNvPr').some(props => props.getAttribute('name') === id));
    const webSlide = tags(web, 'section').find(node => node.getAttribute('data-slide-id') === slide.id);
    check(webSlide?.getAttribute('aria-label') === slide.title && texts(xml, 'a:t').includes(slide.title), `${slide.id}:title`);
    for (const block of slide.blocks) {
      const node = elements.find(el => el.getAttribute('data-element-id') === block.id);
      const label = `${slide.id}/${block.id}`;
      if (!node) { failures.push(`${label}:missing-web-element`); continue; }
      if (block.type === 'text') {
        const shape = native(block.id, 'p:sp');
        const text = shape && tags(shape, 'a:p').map(p => texts(p, 'a:t').join('')).join('\n');
        check(node.textContent === block.text && text === block.text, `${label}:editable-text`);
      } else if (block.type === 'table') {
        const expected = [...block.columns, ...block.rows.flat().map(String)];
        const table = native(block.id, 'p:graphicFrame');
        const cells = table && tags(table, 'a:tbl').flatMap(tbl => tags(tbl, 'a:tc').map(cell => texts(cell, 'a:t').join('')));
        check(isDeepStrictEqual([...texts(node, 'th'), ...texts(node, 'td')], expected) && isDeepStrictEqual(cells, expected), `${label}:editable-table`);
      } else if (block.type === 'chart') {
        const values = block.series.flatMap(series => series.values);
        const webValues = tags(node, '*').filter(point => point.hasAttribute('data-value')).map(point => Number(point.getAttribute('data-value')));
        const chartName = chartNames[chartIndex];
        const chart = chartParts[chartIndex++];
        const pptxValues = chart && tags(chart, block.chartType === 'scatter' ? 'c:yVal' : 'c:val').flatMap(series => texts(series, 'c:v').map(Number));
        const labels = chart && tags(chart, 'c:cat').map(series => texts(series, 'c:v'));
        const seriesNames = chart && tags(chart, 'c:ser').map(series => tags(series, 'c:tx').flatMap(tx => texts(tx, 'c:v')).join(''));
        check(Boolean(chart && native(block.id, 'p:graphicFrame')) && isDeepStrictEqual(webValues, values) && isDeepStrictEqual(pptxValues, values), `${label}:native-chart-numbers`);
        check(isDeepStrictEqual(seriesNames, block.series.map(series => series.name)), `${label}:native-chart-series`);
        if (block.chartType !== 'scatter') check(labels?.length === block.series.length && labels.every(series => isDeepStrictEqual(series, block.labels)), `${label}:native-chart-labels`);
        const id = chartName?.match(/chart(\d+)\.xml$/)?.[1];
        const workbook = zip.file(`ppt/embeddings/Microsoft_Excel_Worksheet${id}.xlsx`);
        check(Boolean(workbook && await matchesWorkbook(await workbook.async('nodebuffer'), block)), `${label}:editable-workbook-values`);
      } else if (block.type === 'formula') {
        const picture = native(block.id, 'p:pic');
        const alt = picture && tags(picture, 'p:cNvPr')[0]?.getAttribute('descr');
        check(tags(node, 'annotation').some(item => item.getAttribute('encoding') === 'application/x-tex' && item.textContent === block.latex) && alt === `Formula: ${block.latex}`, `${label}:formula-source+svg`);
      } else if (block.type === 'image') {
        const picture = native(block.id, 'p:pic');
        const image = tags(node, 'img')[0];
        check(image?.getAttribute('alt') === block.alt && image?.getAttribute('src') === block.src && Boolean(picture), `${label}:embedded-image`);
      }
    }
  }
  check(chartIndex === chartParts.length && chartIndex === worksheets.length, 'native-chart-workbooks');
  return { structurePassed: true, semanticPassed: failures.length === 0, failures, nativeWorkbooks: worksheets.length };
}
