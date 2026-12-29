/** What was measured, for the person who runs it. */
import { BLIND_SPOT_KINDS } from '../check/blindSpots.ts';
import type { Built } from './build.ts';

const SHOWN = 10;

export function counts({ bundle }: Built) {
  const tests = { total: bundle.tests.length, passed: 0, failed: 0, flaky: 0, skipped: 0 };
  for (const t of bundle.tests) tests[t.status]++;
  const { functions } = bundle.code;
  return {
    tests,
    functions: functions.length,
    // Null lines: it ran, but which of them is not known.
    functionsRun: functions.filter((f) => f.coveredE2e !== 0).length,
    apiOperations: new Set(bundle.api.calls.map((c) => `${c.method} ${c.path}`)).size,
  };
}

export function summary(built: Built, file: string, uploadArgument: string): string {
  const { bundle, notes, dropped } = built;
  const n = counts(built);
  const measured = bundle.components.filter((c) => c.status === 'measured');
  const lines = ['', 'Report ready.'];
  lines.push(
    `Tests: ${n.tests.total} (${n.tests.passed} passed, ${n.tests.failed} failed, ${n.tests.flaky} flaky, ${n.tests.skipped} skipped)`,
  );
  if (bundle.partial) lines.push(`  Partial run: ${bundle.partial.testsRun} of ${bundle.partial.testsTotal} tests ran. ${bundle.partial.reason}`);
  lines.push(
    measured.length
      ? `Functions: ${n.functions} in ${measured.map((c) => c.name).join(', ')}, ${n.functionsRun} run by the tests`
      : 'Functions: none measured',
  );
  if (bundle.api.status === 'measured') {
    const spec = bundle.api.hasSpec ? 'checked against the API spec' : 'no API spec, so no field names';
    lines.push(`API operations: ${n.apiOperations} (${spec})`);
    if (dropped?.otherOrigin) lines.push(`  ${dropped.otherOrigin} calls to other hosts are left out.`);
  }
  for (const c of bundle.components) {
    if (c.status !== 'measured') lines.push(`Not measured: ${c.name}. ${c.reason ?? ''}`.trimEnd());
    for (const note of c.notes ?? []) lines.push(`Note on ${c.name}: ${note}`);
  }
  if (bundle.api.status !== 'measured') lines.push(`Not measured: API calls. ${bundle.api.reason}`);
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
