import type { IssueCategory } from '../../auditor/src/audit.js';
import type { Block, Box, Slide } from '../../schema/src/index.js';

export interface EvalCase {
  case_id: string;
  input: unknown;
  schemaAccepted: boolean;
  expectedDefects: { elementId: string; category: IssueCategory }[];
  mustPreserve: { blockId: string; fields: string[] }[];
  repairability: 'clean' | 'repairable' | 'manual' | 'invalid';
  evidence?: boolean;
}

type FixtureBlock = { id: string; type: Block['type']; layout?: Partial<Box> } & Record<string, unknown>;
const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const text = (text: string, layout?: Box, id = 'body') => ({ type: 'text' as const, id, text, layout });
const table = (count: number, layout?: Box) => ({ type: 'table' as const, id: 'table', layout, columns: ['Sample', 'Measurement'], rows: Array.from({ length: count }, (_, index) => [`Specimen ${index + 1}`, index * 0.125 - 1.5]), simulated: true });
const chart = (chartType: 'bar' | 'line' | 'scatter') => ({ type: 'chart' as const, id: 'chart', chartType, labels: ['North', 'South', 'West'], series: [{ name: 'Series A', values: [-0.125, 0, 3.75] }, { name: 'Series B', values: [1.25, 0.375, -1] }] });
const format = (latex: string) => ({ type: 'formula' as const, id: 'math', latex, caption: 'Retained expression' });
const embedded = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX2QAAAAASUVORK5CYII=';
const image = (naturalWidth: number, naturalHeight: number, fit = 'contain') => ({ type: 'image' as const, id: 'image', src: embedded, alt: 'Calibration tile', naturalWidth, naturalHeight, fit, caption: 'One-pixel calibration tile' });
const fields: Record<Block['type'], string[]> = {
  text: ['text'], formula: ['latex', 'caption'], process: ['steps'], architecture: ['nodes', 'edges'],
  table: ['columns', 'rows', 'simulated'], chart: ['labels', 'series', 'chartType', 'simulated'], image: ['src', 'alt', 'naturalWidth', 'naturalHeight', 'fit', 'caption'],
};

function fixture(case_id: string, blocks: FixtureBlock[], repairability: EvalCase['repairability'] = 'clean',
  defects: [string, IssueCategory][] = [], options: { type?: Slide['type']; theme?: string; evidence?: boolean } = {}): EvalCase {
  return {
    case_id,
    input: { id: case_id, title: 'Layout calibration', theme: options.theme, slides: [{
      id: 'page', title: 'Layout calibration', type: options.type, keyMessage: 'Known fixture values', blocks,
      sources: [{ id: 'fixture', title: 'Hand-labelled test input', note: 'Fixed values for regression' }],
      speakerNotes: 'Retain the source and literal values.', constraints: { preserve: blocks.map(block => block.id) },
    }] },
    schemaAccepted: repairability !== 'invalid',
    expectedDefects: defects.map(([elementId, category]) => ({ elementId, category })),
    mustPreserve: repairability === 'invalid' ? [] : blocks.map(block => ({ blockId: block.id, fields: fields[block.type] })),
    repairability, evidence: options.evidence,
  };
}

const statement = 'Batch 17 retained the original measurement. ';
const tooLong = statement.repeat(270);
const overlap = [text('Reference claim', box(64, 205, 450, 130), 'reference'), text('Retain exact B', box(360, 270, 460, 125))];
const editablePair = [table(3, box(64, 200, 550, 425)), { ...chart('bar'), layout: box(640, 200, 574, 425) }];

// Labels describe known geometry/content properties of the authored inputs.
// Detection and repair code never supplies case truth.
export const cases: EvalCase[] = [
  fixture('normal-body', [text('Baseline statement.')]),
  fixture('normal-cjk', [text('保留原始数字 −0.125 和量纲。')]),
  fixture('normal-line-breaks', [text('First line\nSecond line\nThird line')]),
  fixture('normal-literal-markup', [text('<literal> & "quoted"')]),
  fixture('normal-title-only', [], 'clean', [], { type: 'title' }),
  fixture('normal-dark-theme', [text('Same material in dark theme.')], 'clean', [], { theme: 'tech-dashboard' }),
  fixture('normal-columns', [text('Left column'), text('Right column', undefined, 'right')], 'clean', [], { type: 'two-column' }),
  fixture('table-editable', [table(4)]),
  fixture('table-chart-native', editablePair, 'clean', [], { type: 'comparison' }),
  fixture('chart-bar-negative-zero', [chart('bar')]),
  fixture('chart-line-fractional', [chart('line')]),
  fixture('chart-scatter-fractional', [chart('scatter')]),
  fixture('formula-fraction', [format('\\frac{3}{8} + x^2')]),
  fixture('formula-sum', [format('\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}')]),
  fixture('image-contain-square', [image(1, 1)]),
  fixture('image-cover-square', [image(1, 1, 'cover')]),
  fixture('bounds-left', [text('Move right', box(-35, 220, 390, 90))], 'repairable', [['body', 'out-of-bounds']]),
  fixture('bounds-right', [text('Move left', box(1080, 220, 490, 90))], 'repairable', [['body', 'out-of-bounds']]),
  fixture('bounds-bottom', [text('Move up', box(64, 710, 422, 92))], 'repairable', [['body', 'out-of-bounds']]),
  fixture('bounds-top', [text('Move down', box(64, -92, 422, 72))], 'repairable', [['body', 'out-of-bounds']]),
  fixture('overlap-blocks', overlap, 'repairable', [['body', 'overlap']], { evidence: true }),
  fixture('overflow-grow-text', [text(statement.repeat(4), box(64, 220, 430, 41))], 'repairable', [['body', 'text-overflow']]),
  fixture('overflow-widen-text', [text(statement.repeat(18), box(64, 220, 100, 82))], 'repairable', [['body', 'text-overflow']], { evidence: true }),
  fixture('overflow-widen-cjk', [text('必须完整保留数据点和备注。'.repeat(41), box(90, 220, 100, 70))], 'repairable', [['body', 'text-overflow']]),
  fixture('overflow-grow-table', [table(5, box(64, 200, 1080, 95))], 'repairable', [['table', 'text-overflow']], { evidence: true }),
  fixture('overflow-widen-table', [table(4, box(65, 220, 88, 115))], 'repairable', [['table', 'text-overflow']]),
  fixture('overflow-manual-table', [table(23, box(64, 200, 1100, 430))], 'manual', [['table', 'text-overflow']], { evidence: true }),
  fixture('overflow-manual-text', [text(tooLong, box(64, 200, 225, 118))], 'manual', [['body', 'text-overflow']]),
  fixture('contrast-near-white', [{ ...text('Readable contrast'), color: '#ffffff' }], 'repairable', [['body', 'contrast']]),
  fixture('font-under-minimum', [{ ...text('Readable size'), fontSize: 12 }], 'repairable', [['body', 'font-size']]),
  fixture('image-declared-ratio-mismatch', [image(4, 1)], 'manual', [['image', 'image-distortion']], { evidence: true }),
  fixture('schema-duplicate-id', [text('One'), text('Two')], 'invalid'),
  fixture('schema-table-row-width', [{ ...table(3), rows: [['missing field']] }], 'invalid'),
  fixture('schema-chart-values-mismatch', [{ ...chart('bar'), series: [{ name: 'Wrong', values: [1] }] }], 'invalid'),
  fixture('schema-remote-image', [{ ...image(1, 1), src: 'https://example.com/calibration.png' }], 'invalid'),
  fixture('schema-negative-width', [text('Invalid geometry', box(64, 200, -2, 110))], 'invalid'),
];
