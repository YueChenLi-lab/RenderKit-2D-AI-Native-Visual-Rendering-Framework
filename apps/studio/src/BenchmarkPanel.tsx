import { useState } from 'react';
import { z } from 'zod';

const variants = ['raw', 'baseline', 'current'] as const;
const measurement = z.object({ keys: z.array(z.string()) });
const reportSchema = z.object({
  version: z.literal(1), schema: z.object({ cases: z.number().int(), accepted: z.number().int() }),
  environment: z.object({ chromium: z.string().nullable() }),
  rows: z.array(z.object({ case_id: z.string(), variant: z.enum(variants), schemaAccepted: z.boolean(),
    repairability: z.enum(['clean', 'repairable', 'manual', 'invalid']), expectedDefects: z.array(z.string()),
    static: measurement.optional(), chromium: measurement.optional(), iterations: z.number().optional(),
    artifact: z.object({ semanticPassed: z.boolean() }).optional(),
  })).max(2_000),
});

export function BenchmarkPanel() {
  const [report, setReport] = useState<z.infer<typeof reportSchema>>();
  const [error, setError] = useState('');
  const [method, setMethod] = useState<'static' | 'chromium'>('static');
  const [variant, setVariant] = useState<(typeof variants)[number]>('current');
  async function load(file?: File) {
    if (!file) return;
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('Report exceeds 5 MiB.');
      const result = reportSchema.safeParse(JSON.parse(await file.text()));
      if (!result.success) throw new Error('Select a RenderKit visual benchmark results.json file.');
      setReport(result.data);
      setError('');
      if (!result.data.environment.chromium) setMethod('static');
    } catch (failure) {
      setReport(undefined);
      setError(failure instanceof Error && !(failure instanceof SyntaxError) ? failure.message : 'The file does not contain valid JSON.');
    }
  }
  return <details className="benchmark-panel">
    <summary>Visual benchmark</summary>
    <p>Load the local <code>results.json</code> from <code>npm run benchmark</code>.</p>
    <label>Benchmark result file <input type="file" accept=".json,application/json" onChange={event => void load(event.target.files?.[0])} /></label>
    {error && <p role="alert">{error}</p>}
    {report && <>
      <p role="status">Schema accepted {report.schema.accepted} of {report.schema.cases} cases. {report.environment.chromium ? `Chromium ${report.environment.chromium}.` : 'Chromium was not run.'}</p>
      <div className="benchmark-controls">
        <label>Audit method <select value={method} onChange={event => setMethod(event.target.value as typeof method)}>
          <option value="static">Static geometry</option><option value="chromium" disabled={!report.environment.chromium}>Chromium DOM + geometry</option>
        </select></label>
        <label>Repair variant <select value={variant} onChange={event => setVariant(event.target.value as typeof variant)}>
          <option value="raw">Raw input</option><option value="baseline">Baseline repair</option><option value="current">Current repair</option>
        </select></label>
      </div>
      <div className="benchmark-table" tabIndex={0}>
        <table aria-label="Visual benchmark cases"><thead><tr><th>Case</th><th>Label</th><th>Expected defects</th><th>Reported defects</th><th>Rounds</th><th>Web/PPTX content</th></tr></thead>
          <tbody>{report.rows.filter(row => row.variant === variant).map(row => <tr key={row.case_id}>
            <th scope="row">{row.case_id}</th><td>{row.repairability}</td><td>{row.expectedDefects.join(', ') || 'None'}</td>
            <td>{row[method] ? row[method]!.keys.join(', ') || 'None' : row.schemaAccepted ? 'Unavailable' : 'Schema rejected'}</td>
            <td>{row.iterations ?? '—'}</td><td>{row.artifact ? row.artifact.semanticPassed ? 'Passed' : 'Failed' : '—'}</td>
          </tr>)}</tbody>
        </table>
      </div>
    </>}
  </details>;
}
