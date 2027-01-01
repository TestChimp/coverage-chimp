/** The result of `check` for a person. An agent reads `--json`. */
import { BLIND_SPOT_KINDS } from './blindSpots.js';
import type { CheckResult } from './index.js';

export function describe(r: CheckResult): string {
  const lines: string[] = [];
  const say = (label: string, value: unknown) => lines.push(`${label}: ${value ?? 'unknown'}`);
  say('Playwright', r.playwright.version);
  say('Config', r.configFile);
  lines.push(`Tests: ${r.tests.count ?? 'unknown'} in ${r.tests.files ?? 'unknown'} files, retries ${r.retries ?? 'unknown'}, workers ${r.workers ?? 'unknown'}`);
  for (const s of r.webServers) lines.push(`Web server: ${s.command} (port ${s.port ?? 'unknown'}${s.running ? ', already running' : ''})`);
  if (!r.webServers.length) lines.push('Web server: none in the config');
  for (const u of r.baseUrls) lines.push(`URL: ${u.url}${u.local ? '' : ' (not this machine)'}${u.file ? `, set in ${u.file}:${u.line}` : ''}`);
  say(
    'Coverage config',
    r.coverageConfig.valid
      ? r.coverageConfig.components.map((c) => `${c.name} (${c.collectors.join(', ')})`).join(', ')
      : r.coverageConfig.found ? 'not valid' : 'none',
  );
  for (const command of r.unitTests.commands) lines.push(`Unit tests run first: ${command}`);
  for (const i of r.inspect) lines.push(`Inspector: ${i.component}, app port ${i.appPort}, inspector port ${i.inspectorPort}`);
  say('Commit', r.git.commit);
  for (const file of r.git.uncommittedSourceFiles.slice(0, 10)) lines.push(`  not committed: ${file}`);
  if (r.python) lines.push(`Python: ${r.python.interpreter ?? 'not found'}, coverage.py ${r.python.coverageVersion ?? 'not installed'}`);
  if (r.java) lines.push(`Java: JaCoCo ${r.java.jacocoVersion} ${r.java.jacocoFound ? 'found' : 'missing'}`);
  if (r.blindSpotsTotal) {
    lines.push(`Possible gaps: ${r.blindSpotsTotal}. ${r.blindSpotsNote}`);
    for (const b of r.blindSpots.slice(0, 20)) lines.push(`  ${b.file}:${b.line} ${BLIND_SPOT_KINDS[b.kind]}`);
    if (r.blindSpotsTotal > 20) lines.push(`  and ${r.blindSpotsTotal - 20} more, see --json`);
  }
  if (r.mocksBackend.length) {
    lines.push(`Mocked requests: ${r.mocking!.testFilesMocking} of ${r.mocking!.testFiles} test files`);
    for (const m of r.mocksBackend.slice(0, 20)) lines.push(`  ${m.pattern}${m.external ? ' (not your API)' : ''}`);
  }
  for (const w of r.warnings) lines.push(`Note: ${w}`);
  for (const p of r.problems) lines.push(`Problem: ${p.message}`);
  lines.push(r.ok ? 'Ready to run.' : 'run would stop on the problems above.');
  return `${lines.join('\n')}\n`;
}
