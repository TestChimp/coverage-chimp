/**
 * The `components` and `code` parts of the bundle: the functions of the tested commit, and which of their lines the
 * run covered. A component that was not measured has its reason and no functions, so no number can be read into it.
 */
import fs from 'node:fs';
import path from 'node:path';
import * as lib from '@testchimp/code-coverage';
import type { CodeCoverageConfig, ScannedFile, Unit } from '@testchimp/code-coverage';
import type { CollectorResult } from '../run/collectors.ts';
import { logBodies } from '../run/log.ts';
import { byText, capped, publishable } from './publish.ts';
import { MissingObject, NOT_HERE, OfflineRepo } from './repo.ts';

export interface Component {
  name: string;
  language: string;
  status: CollectorResult['status'];
  /** Why it is not measured or, for a measured one, what its numbers do not include. */
  reason?: string;
  /** Added by the bundle: what the numbers of this component leave out. */
  notes?: string[];
}

export interface CodeFunction {
  id: string;
  component: string;
  path: string;
  name: string;
  signature: string;
  startLine: number;
  endLine: number;
  executable: number;
  /** Null: it ran, but which of its lines is not known. */
  coveredE2e: number | null;
  unit: number | null;
  tests: string[];
}

export interface CodeResults {
  components: Component[];
  functions: CodeFunction[];
  /** For the person who runs it. Not part of the bundle. */
  notes: string[];
}

type ComponentConfig = CodeCoverageConfig['components'][number];

const NO_COLLECTOR = 'This component has no collector in .testchimp/coverage.json.';
const NOTHING_MATCHES = 'Nothing that was collected matches a function of this component at the tested commit.';
const NO_COMMIT = 'The repo has no commit.';

export async function codeResults(
  collectorLog: string,
  repo: string,
  config: CodeCoverageConfig,
  collectors: CollectorResult[],
): Promise<CodeResults> {
  const notes: string[] = [];
  const git = new OfflineRepo(repo);
  const head = await git.resolveCommit('HEAD');
  const scope = lib.makeScope(config.components, { useDefaultExcludes: config.useDefaultExcludes });
  let inventory = new Map<string, ScannedFile>();
  let unreadable: string | undefined;
  if (!head) unreadable = NO_COMMIT;
  else {
    try {
      inventory = await lib.inventoryAtCommit(git, head, { scope });
    } catch (error) {
      if (!(error instanceof MissingObject)) throw error;
      unreadable = NOT_HERE;
    }
  }
  const files = [...inventory.values()];
  const components = config.components.map((c) => {
    const language = c.language ?? files.find((f) => f.componentName === c.name)?.language ?? 'unknown';
    const own = collectors.filter((r) => r.component === c.name);
    const component = { name: capped(c.name), language, ...statusOf(own) };
    return { config: c, component };
  });

  const { lines, stale, tests } = readEvidence(collectorLog, inventory);
  const functions: CodeFunction[] = [];
  let unsure = 0;
  for (const { config: own, component } of components) {
    if (component.status !== 'measured') continue;
    const scanned = files.filter((f) => f.componentName === own.name);
    const units = scanned.flatMap((file) => file.units.map((unit) => ({ file, unit })));
    if (unreadable || !units.some(({ unit }) => lines.has(unit.functionId))) {
      component.status = 'not_measured';
      component.reason = unreadable ?? NOTHING_MATCHES;
      continue;
    }
    const unitCoverage = await unitReports(git, head!, own, scanned, notes);
    for (const { file, unit } of units) {
      const ran = lines.get(unit.functionId);
      const executable = ran?.executable ?? bodyLines(unit);
      const ranBy = [...(tests.get(unit.functionId) ?? [])].sort(byText);
      // Run by a test, or as other code than what is committed: 0 would say that it did not run.
      const covered = ran?.covered.size || (ranBy.length || stale.has(unit.functionId) ? null : 0);
      if (covered === null) unsure++;
      functions.push({
        id: unit.functionId,
        component: component.name,
        path: capped(file.path),
        name: publishable(unit.name),
        signature: publishable(unit.signature),
        startLine: unit.startLine,
        endLine: unit.endLine,
        executable: executable.size,
        coveredE2e: covered,
        unit: unitLines(unitCoverage?.get(file.path), unit, executable),
        tests: ranBy,
      });
    }
  }
  if (unsure) notes.push(`Which lines ran is not known for ${unsure} function${unsure === 1 ? '' : 's'} that did run.`);
  functions.sort(
    (a, b) => byText(a.component, b.component) || byText(a.path, b.path) || a.startLine - b.startLine || byText(a.id, b.id),
  );
  return { components: components.map((c) => c.component).sort((a, b) => byText(a.name, b.name)), functions, notes };
}

/** One status for a component from those of its collectors, with what they said. */
function statusOf(collectors: CollectorResult[]): Pick<Component, 'status' | 'reason'> {
  if (!collectors.length) return { status: 'not_measured', reason: NO_COLLECTOR };
  const status =
    (['not_supported', 'not_measured'] as const).find((s) => collectors.some((c) => c.status === s)) ?? 'measured';
  const said = collectors.flatMap((c) => {
    const text = status === 'measured' ? c.note : c.status === status ? c.reason : undefined;
    return text ? [text] : [];
  });
  return { status, ...(said.length && { reason: capped([...new Set(said)].join(' ')) }) };
}

interface Lines {
  executable: Set<number>;
  covered: Set<number>;
}

interface FunctionEvidence {
  functionId: string;
  bodyHash: string;
  componentName: string;
  executableRelLines: number[];
  coveredRelLines: number[];
}

interface TestEvidence {
  batchInvocationId?: string;
  functionIds?: string[];
  tests?: { testExecutionRef: string; coveredBitset: string }[];
}

/** An attempt and a repeat of a test are the same test. */
const ATTEMPT = /_attempt_\d+(_r\d+)?$/;
const TEST_ID = /^[\w-]{1,100}$/;

/** Lines by function, from client and server alike, and which tests ran it. Only the client is known by test. */
function readEvidence(log: string, inventory: Map<string, ScannedFile>) {
  const known = new Map<string, { unit: Unit; component: string }>();
  for (const file of inventory.values()) {
    for (const unit of file.units) known.set(unit.functionId, { unit, component: file.componentName });
  }
  const lines = new Map<string, Lines>();
  /** Functions that ran with another body than the committed one. */
  const stale = new Set<string>();
  for (const body of logBodies<{ evidence?: FunctionEvidence[] }>(log, '/ingest_code_function_evidence')) {
    for (const e of body.evidence ?? []) {
      const at = known.get(e.functionId);
      if (!at || at.component !== e.componentName) continue;
      if (at.unit.bodyHash !== e.bodyHash) {
        // Its line numbers are those of other code.
        if (e.coveredRelLines.length) stale.add(e.functionId);
        continue;
      }
      let ran = lines.get(e.functionId);
      if (!ran) lines.set(e.functionId, (ran = { executable: new Set(), covered: new Set() }));
      for (const line of e.executableRelLines) ran.executable.add(line);
      for (const line of e.coveredRelLines) ran.covered.add(line);
    }
  }
  // The order of the functions comes with the first part only.
  const order = new Map<string, string[]>();
  const parts = [...logBodies<TestEvidence>(log, '/ingest_code_test_evidence')];
  for (const part of parts) if (part.functionIds?.length) order.set(part.batchInvocationId ?? '', part.functionIds);
  const tests = new Map<string, Set<string>>();
  for (const part of parts) {
    const ids = order.get(part.batchInvocationId ?? '') ?? [];
    for (const { testExecutionRef, coveredBitset } of part.tests ?? []) {
      const test = testExecutionRef.replace(ATTEMPT, '');
      if (!TEST_ID.test(test)) continue;
      for (const id of lib.decodeBitset(ids, coveredBitset)) {
        let ran = tests.get(id);
        if (!ran) tests.set(id, (ran = new Set()));
        ran.add(test);
      }
    }
  }
  return { lines, stale, tests };
}

/** The lines of a function that no coverage tool saw: its body, or all of it when that is one line. */
function bodyLines(unit: Unit): Set<number> {
  const body = unit.codeRelLines.filter((line) => line >= unit.bodyStartRel);
  return new Set(body.length ? body : unit.codeRelLines);
}

/** Null when the reports say nothing about the function: that is not 0. */
function unitLines(cov: lib.LineCoverage | undefined, unit: Unit, executable: Set<number>): number | null {
  if (!cov) return null;
  const seen = [...executable].filter((line) => cov.executable.has(unit.startLine + line));
  return seen.length ? seen.filter((line) => cov.covered.has(unit.startLine + line)).length : null;
}

/**
 * Line coverage from the unit test reports that are there. We never run unit tests. A report counts when it is newer
 * than the tested commit and than every source file of the component, so that it cannot be of older code.
 */
async function unitReports(
  git: OfflineRepo,
  head: string,
  component: ComponentConfig,
  files: ScannedFile[],
  notes: string[],
): Promise<lib.CoverageByPath | undefined> {
  const entries = (component.testReports ?? []).filter((entry) => entry.layers.includes('unit'));
  if (!entries.length) return undefined;
  const committed = Number((await git.git(['show', '-s', '--format=%ct', head])).trim()) * 1000;
  const newest = files.reduce((latest, f) => Math.max(latest, modified(path.join(git.root, f.path))), committed);
  const paths = new Set(files.map((f) => f.path));
  const resolve: lib.ResolvePath = (report, sources) => {
    for (const source of ['', ...(sources ?? [])]) {
      const found = lib.normalizeSourcePath(source ? path.posix.join(source, report) : report, {
        repoRoot: git.root,
        pathMap: component.pathMap,
      });
      if (found && paths.has(found)) return found;
    }
    // JaCoCo names a file by its package only.
    const ending = [...paths].filter((p) => /\.(java|kt)$/.test(report) && p.endsWith(`/${report}`));
    return ending.length === 1 ? ending[0]! : null;
  };
  let coverage: lib.CoverageByPath = new Map();
  const hits: Map<string, lib.FunctionHit[]> = new Map();
  let used = false;
  for (const entry of entries) {
    const where = `${component.name}: the unit test report at ${entry.path}`;
    try {
      const found = lib.freshReportFiles(git.root, entry.path, 0, entry.format);
      const fresh = found.filter((file) => modified(file) > newest);
      if (!fresh.length) {
        notes.push(`${where} ${found.length ? 'is older than the code, so it was not used' : 'was not found'}.`);
        continue;
      }
      if (entry.format === 'jacoco-exec' && !hasJacoco()) {
        notes.push(`${where} needs the JaCoCo tool, which is not on this machine. Nothing is downloaded.`);
        continue;
      }
      const report = await lib.readTestReport(git.root, entry, fresh, resolve, component.sourceRoots);
      coverage = lib.mergeCoverage(coverage, report.coverage);
      lib.mergeFunctionHits(hits, report.functionHits);
      used = true;
    } catch {
      // The error can quote the file.
      notes.push(`${where} could not be read.`);
    }
  }
  if (!used) return undefined;
  return lib.applyFunctionHits(coverage, hits, new Map(files.map((f) => [f.path, f.units])));
}

function modified(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0; // Not checked out.
  }
}

function hasJacoco(): boolean {
  try {
    lib.verifiedJar(path.join(lib.toolsDir(), `jacococli-${lib.JACOCO_VERSION}.jar`));
    return true;
  } catch {
    return false;
  }
}
