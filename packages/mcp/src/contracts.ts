import { z } from 'zod';

export const maxInputBytes = 2 * 1024 * 1024;
export const tools = {
  validate_document: 'Validate and plan Markdown or semantic JSON. Return a reference to the planned IR.',
  build_web: 'Build a self-contained HTML deck and run static layout checks.',
  build_pptx: 'Build an editable PPTX deck and check its package structure.',
  audit_layout: 'Audit layout using static geometry or opt in to Chromium DOM measurements.',
  repair_layout: 'Apply bounded layout repairs and report remaining defects.',
  export_preview: 'Export offline HTML, or capture a real PNG of one slide with Chromium.',
} as const;
export type ToolName = keyof typeof tools;

const document = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file'), path: z.string().min(1).max(240) }).strict(),
  z.object({ kind: z.literal('inline'), format: z.enum(['markdown', 'json']), text: z.string().min(1).max(maxInputBytes) }).strict(),
]);
const base = z.object({ document }).strict();
const browser = z.boolean().optional().describe('Use the locally installed Chromium for DOM measurements.');
export const inputs = {
  validate_document: base,
  build_web: base,
  build_pptx: base,
  audit_layout: base.extend({ browser }),
  repair_layout: base.extend({ browser, maxIterations: z.number().int().min(0).max(10).optional(), elementId: z.string().min(1).max(200).optional() }),
  export_preview: base.extend({ format: z.enum(['html', 'png']).optional(), slideIndex: z.number().int().min(1).max(50).optional().describe('One-based PNG slide index. Defaults to 1.') }),
};
export type ToolInput = z.infer<typeof base> &
  Omit<z.infer<typeof inputs.repair_layout> & z.infer<typeof inputs.export_preview>, 'document'>;

export const output = z.object({
  status: z.enum(['ok', 'issues', 'error']),
  artifacts: z.array(z.object({ path: z.string(), mediaType: z.string(), bytes: z.number().int().positive(), sha256: z.string() })),
  diagnostics: z.array(z.object({ code: z.string(), message: z.string(), severity: z.enum(['error', 'warning']), slideId: z.string().optional(), elementId: z.string().optional() })),
  metrics: z.object({ durationMs: z.number().nonnegative(), slides: z.number().int().optional(), defectCount: z.number().int().optional(), repairIterations: z.number().int().optional(), auditMethod: z.enum(['geometry', 'browser+geometry']).optional() }),
});
export type ToolOutput = z.infer<typeof output>;

export class RequestError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export function failure(code: string, message: string, started: number): ToolOutput {
  return { status: 'error', artifacts: [], diagnostics: [{ code, message, severity: 'error' }], metrics: { durationMs: performance.now() - started } };
}
