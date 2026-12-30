/**
 * Puts the bundle together from what the run left behind. Nothing raw is taken over: every part comes from the code
 * that strips it, and the names that are the user's own go through `scrub`. The same input gives the same bytes.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as lib from '@testchimp/code-coverage';
import type { CodeCoverageConfig } from '@testchimp/code-coverage';
import { readSpecAt, type SpecDoc } from '../api/gitSpec.ts';
import { apiResult, apiUploads, type ApiCall, type Dropped } from '../api/strip.ts';
import type { BlindSpot, BlindSpotKind } from '../check/blindSpots.ts';
import { changesSince, type Since, type SpecRef } from '../code/changes.ts';
import { byText } from '../code/publish.ts';
import { codeResults, type CodeFunction, type Component } from '../code/results.ts';
import { findStartPoints } from '../code/startPoints.ts';
import { timeOf } from '../code/repo.ts';
import { CliError, GitFailed } from '../errors.ts';
import type { ApiCapture } from '../run/apiCapture.ts';
import type { CollectorResult } from '../run/collectors.ts';
import { gitArgs, gitEnv } from '../run/env.ts';
import { scrub } from './scrub.ts';
import { tooWide } from './validate.ts';

/** One test as our reporter noted it. */
export interface RawTest {
  id: string;
  /** Absolute. */
  file: string;
  line: number;
  title: string;
  /** Playwright's `test.outcome()`. */
  outcome: 'expected' | 'unexpected' | 'flaky' | 'skipped';
  ran: boolean;
}

export interface BundleTest {
  id: string;
  file: string;
  title: string;
  status: 'passed' | 'failed' | 'flaky' | 'skipped';
  blindSpot?: BlindSpotKind;
}

export interface Bundle {
  version: 1;
  cliVersion: string;
  createdAt: string;
  projectName: string;
  commit: { sha: string; date: string; tag?: string };
  partial: null | { reason: string; testsRun: number; testsTotal: number };
  tests: BundleTest[];
  components: Component[];
  code: { functions: CodeFunction[] };
  api: {
    status: 'measured' | 'not_measured' | 'not_supported';
    reason?: string;
    hasSpec: boolean;
    specs: { id: string; doc: SpecDoc }[];
    currentSpec: SpecRef[];
    calls: ApiCall[];
  };
  startPoints: Since[];
  defaultStartPoint: string | null;
}

export interface BuildInput {
  repo: string;
  collectorLog: string;
  tests: RawTest[];
  collectors: CollectorResult[];
  apiCapture: ApiCapture;
  origins: string[];
  blindSpots: BlindSpot[];
  cliVersion: string;
  createdAt: string;
  budgetMs?: number;
  /** Set when the Playwright arguments selected a part of the suite: how many tests the whole of it has. */
  wholeSuite?: number;
}

export interface Built {
  bundle: Bundle;
  /** For the person who runs it. Not part of the bundle. */
  notes: string[];
  dropped?: Dropped;
  /** Where left-out calls went, when no call was the app's. Not part of the bundle. */
  otherOrigins?: string[];
}

const SPEC_NAMES = ['openapi.yaml', 'openapi.yml', 'openapi.json', 'swagger.yaml', 'swagger.yml', 'swagger.json'];
const BUDGET_MS = 60_000;

export async function buildBundle(input: BuildInput): Promise<Built> {
  try {
    return await build(input);
  } catch (error) {
    // Too wide or deep for the stack or for one string.
    if (error instanceof RangeError) throw tooWide();
    throw error;
  }
}

async function build(input: BuildInput): Promise<Built> {
  const repo = fs.realpathSync(input.repo);
  const git = (...args: string[]) => {
    try {
      return execFileSync('git', [...gitArgs, ...args], {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...gitEnv },
      }).trim();
    } catch (error) {
      const { status, stderr } = error as { status?: number; stderr?: string };
      // These two answers of `rev-parse` mean that there is no commit. Anything else is a failure.
      if (args[0] === 'rev-parse' && (status === 1 || /not a git repository/i.test(stderr ?? ''))) return '';
      throw new GitFailed(args);
    }
  };
  const sha = git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
  if (!sha) throw new CliError('Nothing can be reported: coverage is tied to commits, and there is no git commit here.', 1);
  const shown = ['show', '-s', '--format=%ct', sha];
  const date = new Date(timeOf(git(...shown), shown)).toISOString();
  const tag = git('tag', '--points-at', sha).split('\n').sort(byText).find((t) => t && scrub(t) === t);

  // `check` has refused an invalid one before the run.
  const config = lib.loadCodeCoverageConfig(repo) ?? ({ useDefaultExcludes: true, components: [] } as unknown as CodeCoverageConfig);
  const code = await codeResults(input.collectorLog, repo, config, input.collectors);
  const components = code.components;
  const notes: string[] = [];
  // What a measured component's numbers leave out is a note. Only one that is not measured has a reason.
  for (const component of components) {
    const own = code.notes.filter((n) => n.startsWith(`${component.name}: `)).map((n) => n.slice(component.name.length + 2));
    if (component.status === 'measured' && component.reason) {
      own.unshift(component.reason);
      delete component.reason;
    }
    if (own.length) component.notes = own.map((n) => scrub(n));
  }
  notes.push(...code.notes.filter((n) => !components.some((c) => n.startsWith(`${c.name}: `))));

  const specFiles = findSpecs(repo);
  const specs: { service: string; doc: SpecDoc }[] = [];
  for (const { service, file } of specFiles) {
    const read = await readSpecAt(repo, sha, file);
    if (read.spec) specs.push({ service, doc: read.spec });
    else notes.push(`The API spec ${file} was not used. ${read.reason}`);
  }

  const points = await findStartPoints(repo);
  const changes = await changesSince(repo, points.points, input.budgetMs ?? BUDGET_MS, {
    config,
    measured: config.components.filter((c) => components.some((done) => done.name === c.name && done.status === 'measured')).map((c) => c.name),
    specs: specFiles,
  });
  notes.push(...points.notes, ...changes.notes);

  const api = apiResult(input.apiCapture, apiUploads(input.collectorLog), mergeSpecs(specs.map((s) => s.doc)), input.origins);
  const tests = testsOf(input.tests, repo, input.blindSpots);
  const notRun = input.tests.filter((t) => !t.ran).length;

  const bundle: Bundle = {
    version: 1,
    cliVersion: input.cliVersion,
    createdAt: input.createdAt,
    projectName: scrub(path.basename(repo)),
    commit: { sha, date, ...(tag && { tag }) },
    partial: partialOf(input, notRun),
    tests,
    components,
    code: { functions: code.functions.map((f) => ({ ...f, path: scrub(f.path) })) },
    api: {
      status: api.status,
      ...(api.status !== 'measured' && { reason: api.reason }),
      hasSpec: changes.currentSpec.length > 0,
      specs: changes.specs,
      currentSpec: changes.currentSpec,
      calls: api.status === 'measured' ? api.calls : [],
    },
    startPoints: changes.startPoints.map((point) => ({
      ...point,
      functions: {
        ...point.functions,
        deleted: point.functions.deleted.map(({ path: file, name }) => ({ path: scrub(file), name })),
      },
    })),
    defaultStartPoint: changes.defaultStartPoint,
  };
  return {
    bundle,
    notes,
    ...(api.status === 'measured' && { dropped: api.dropped }),
    ...(api.status === 'not_measured' && 'otherOrigins' in api && { otherOrigins: api.otherOrigins }),
  };
}

function partialOf({ tests, wholeSuite }: BuildInput, notRun: number): Bundle['partial'] {
  if (wholeSuite === undefined && !notRun) return null;
  return {
    reason:
      wholeSuite === undefined
        ? 'Playwright stopped before every test had run.'
        : 'Only the tests selected by the Playwright arguments ran.',
    testsRun: tests.filter((t) => t.ran && t.outcome !== 'skipped').length,
    testsTotal: Math.max(wholeSuite ?? 0, tests.length),
  };
}

const STATUS = { expected: 'passed', unexpected: 'failed', flaky: 'flaky', skipped: 'skipped' } as const;

function testsOf(raw: RawTest[], repo: string, blindSpots: BlindSpot[]): BundleTest[] {
  const file = (test: RawTest) => {
    let real = test.file;
    try {
      real = fs.realpathSync(test.file);
    } catch {
      // Gone since the run.
    }
    const relative = path.relative(repo, real);
    return relative.startsWith('..') || path.isAbsolute(relative) ? path.basename(real) : relative.split(path.sep).join('/');
  };
  const located = raw.map((test) => ({ test, file: file(test) }));
  // A place in a test file belongs to the last test written above it, and one in a `beforeAll` to every test there.
  const marked = new Map<string, BlindSpotKind>();
  for (const spot of blindSpots) {
    const own = located.filter((t) => t.file === spot.file);
    const above = Math.max(0, ...own.filter((t) => t.test.line <= spot.line).map((t) => t.test.line));
    for (const { test } of own) {
      if (spot.kind === 'page-in-beforeAll' || test.line === above) marked.set(test.id, spot.kind);
    }
  }
  return located
    .map(({ test, file }) => {
      const blindSpot = marked.get(test.id);
      return { id: test.id, file: scrub(file), title: scrub(test.title), status: STATUS[test.outcome], ...(blindSpot && { blindSpot }) };
    })
    .sort((a, b) => byText(a.file, b.file) || byText(a.title, b.title) || byText(a.id, b.id));
}

/** The specs `.testchimp/coverage.json` names, or else one under a common name. */
function findSpecs(repo: string): { service: string; file: string }[] {
  const named: { service: string; file: string }[] = [];
  try {
    const json = JSON.parse(fs.readFileSync(path.join(repo, '.testchimp', 'coverage.json'), 'utf8'));
    for (const entry of [json, ...(Array.isArray(json.components) ? json.components : [])]) {
      const file = entry?.openapi ?? entry?.spec;
      if (typeof file === 'string') named.push({ service: scrub(String(entry.name ?? 'api')), file });
    }
  } catch {
    // There is none.
  }
  if (named.length) return named;
  const found = ['', 'docs', 'api']
    .flatMap((folder) => SPEC_NAMES.map((name) => path.posix.join(folder, name)))
    .find((file) => fs.existsSync(path.join(repo, file)));
  return found ? [{ service: 'api', file: found }] : [];
}

/** The calls of all services are matched against all paths. Schema names are kept apart. */
function mergeSpecs(docs: SpecDoc[]): SpecDoc | null {
  if (docs.length <= 1) return docs[0] ?? null;
  const paths: SpecDoc['paths'] = {};
  const schemas: NonNullable<SpecDoc['components']>['schemas'] = {};
  docs.forEach((doc, i) => {
    const renamed = JSON.parse(JSON.stringify(doc), (key, value) =>
      key === '$ref' && typeof value === 'string' ? value.replace(/[^/]*$/, (name) => `${i}:${name}`) : value,
    ) as SpecDoc;
    for (const [name, schema] of Object.entries(renamed.components?.schemas ?? renamed.definitions ?? {})) schemas[`${i}:${name}`] = schema;
    for (const [template, methods] of Object.entries(renamed.paths)) paths[template] = { ...methods, ...paths[template] };
  });
  return { openapi: '3.0.0', paths, components: { schemas } };
}
