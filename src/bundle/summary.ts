/** What was measured, for the person who runs it. */
import { BLIND_SPOT_KINDS } from '../check/blindSpots.ts';
import type { Built } from './build.ts';

const SHOWN = 10;

/** A count of something that was not measured is null, never 0. */
export function counts({ bundle, otherOrigins }: Built) {
  const tests = { total: bundle.tests.length, passed: 0, failed: 0, flaky: 0, skipped: 0 };
  for (const t of bundle.tests) tests[t.status]++;
  const { components, api } = bundle;
  const { functions } = bundle.code;
  const measured = components.some((c) => c.status === 'measured');
  const operations = api.status === 'measured' ? new Set(api.calls.map((c) => `${c.method} ${c.path}`)).size : null;
  return {
    tests,
    functions: measured
      ? {
          status: 'measured' as const,
          count: functions.length,
          // Null lines: it ran, but which of them is not known.
          run: functions.filter((f) => f.coveredE2e !== 0).length,
        }
      : {
          status: components.length && components.every((c) => c.status === 'not_supported') ? ('not_supported' as const) : ('not_measured' as const),
          reason: components.map((c) => `${c.name}: ${c.reason}`).join(' ') || 'There is no .testchimp/coverage.json in the repo.',
          count: null,
          run: null,
        },
    apiOperations: { status: api.status, ...(api.reason && { reason: api.reason }), count: operations, ...(otherOrigins && { leftOutHosts: otherOrigins }) },
  };
}

export function summary(built: Built, file: string, uploadArgument: string): string {
  const { bundle, notes, dropped, otherOrigins } = built;
  const n = counts(built);
  const measured = bundle.components.filter((c) => c.status === 'measured');
  const lines = ['', 'Report ready.'];
  lines.push(
    `Tests: ${n.tests.total} (${n.tests.passed} passed, ${n.tests.failed} failed, ${n.tests.flaky} flaky, ${n.tests.skipped} skipped)`,
  );
  if (bundle.partial) lines.push(`  Partial run: ${bundle.partial.testsRun} of ${bundle.partial.testsTotal} tests ran. ${bundle.partial.reason}`);
  lines.push(
    measured.length
      ? `Functions: ${n.functions.count} (${measured.map((c) => c.name).join(', ')}), ${n.functions.run} run by the tests`
      : 'Functions: none measured',
  );
  if (bundle.api.status === 'measured') {
    const spec = bundle.api.hasSpec ? 'checked against the API spec' : 'no API spec, so no field names';
    lines.push(`API operations: ${n.apiOperations.count} (${spec})`);
    if (dropped?.otherOrigin) lines.push(`  ${dropped.otherOrigin} calls to other hosts are left out.`);
  }
  for (const c of bundle.components) {
    if (c.status !== 'measured') lines.push(`Not measured: ${c.name}. ${c.reason ?? ''}`.trimEnd());
    for (const note of c.notes ?? []) lines.push(`Note on ${c.name}: ${note}`);
  }
  if (bundle.api.status !== 'measured') lines.push(`Not measured: API calls. ${bundle.api.reason}`);
  if (otherOrigins) lines.push(`  Calls went to: ${otherOrigins.join(', ')} (shown here only, not in the report).`);
  if (!bundle.components.length) lines.push('Not measured: code. There is no .testchimp/coverage.json in the repo.');
  for (const note of notes) lines.push(`Note: ${note}`);

  const spots = bundle.tests.filter((t) => t.blindSpot);
  if (spots.length) {
    lines.push(`Possible gaps in ${spots.length} tests, where browser code and API calls may be missing:`);
    for (const t of spots.slice(0, SHOWN)) lines.push(`  ${t.file}: ${t.title} (${BLIND_SPOT_KINDS[t.blindSpot!]})`);
    if (spots.length > SHOWN) lines.push(`  and ${spots.length - SHOWN} more, see the file`);
  }

  lines.push(
    '',
    'Included: function names and signatures, file paths and line numbers, test names with pass or fail,',
    '  API methods, paths, status codes and tests, and field names and enum values that are in your API spec,',
    '  what changed since earlier commits, the commit and project folder name.',
    'Not included: source code, request or response values, headers, secrets.',
    `File: ${file}`,
    `Nothing has been uploaded. To share it: coverage-chimp upload ${uploadArgument}`,
  );
  return `${lines.join('\n')}\n`;
}
