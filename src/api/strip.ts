/**
 * What of the captured API calls may reach the report. The report is public, so this builds each call from nothing:
 * a method, a status and flags; a path, field names and enum values copied from the spec; and without a spec, only the
 * words of the path that every API is made of. No string is taken over from a call because it looks harmless.
 */
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { isLocalHost, parseAddress } from '../check/urls.ts';
import type { ApiCapture } from '../run/apiCapture.ts';
import { segmentsOf, templatePath } from './paths.ts';
import { METHODS, safeName, safeValue, type Parameter, type Scalar, type Schema, type SpecDoc } from './spec.ts';

export interface EnumValue {
  pointer: string;
  value: Scalar;
}

export interface ApiCall {
  method: string;
  path: string;
  status: number;
  mocked: boolean;
  tests: string[];
  count: number;
  requestFields: string[];
  requestEnums: EnumValue[];
  queryParams: string[];
  responseFields: string[];
  responseEnums: EnumValue[];
}

/** One `ingest_api_operation_interactions` body, as the reporter sent it. */
export interface Upload {
  interactions?: unknown[];
  /** Added by our reporter: Playwright's id of the test. The rest of what names the test holds its titles. */
  coverageChimpTestId?: unknown;
}

export interface Dropped {
  /** Calls to another host than the app's. */
  otherOrigin: number;
  /** Calls of which it is not known where they went. */
  unknownOrigin: number;
  staticFile: number;
  unreadable: number;
}

const ROUTE = '/ingest_api_operation_interactions';
const LIMIT = 500;

/** The uploads in the collector's log, one at a time: it can be larger than a string may be. */
export function* apiUploads(logFile: string): Generator<Upload> {
  const file = fs.openSync(logFile, 'r');
  try {
    const chunk = Buffer.alloc(1 << 16);
    const decoder = new StringDecoder('utf8');
    let line: string[] = [];
    for (let read; (read = fs.readSync(file, chunk)) > 0; ) {
      const [first = '', ...rest] = decoder.write(chunk.subarray(0, read)).split('\n');
      line.push(first);
      for (const next of rest) {
        const upload = uploadOf(line.join(''));
        if (upload) yield upload;
        line = [next];
      }
    }
  } finally {
    fs.closeSync(file);
  }
}

function uploadOf(line: string): Upload | undefined {
  if (!line.includes(ROUTE)) return undefined;
  try {
    const { url, body } = JSON.parse(line);
    return url.split('?')[0].endsWith(ROUTE) && body && typeof body === 'object' ? body : undefined;
  } catch {
    return undefined;
  }
}

/** The app is what Playwright starts and what the tests take as their base URL, as `check` found them. */
export function appOrigins(checked: {
  baseUrls: { url: string }[];
  webServers: { url: string | null; port?: number | null }[];
}): string[] {
  const servers = checked.webServers.flatMap(({ url, port }) => {
    if (url) return [url];
    // Playwright waits for the port on this machine, under whichever of its names.
    return port ? ['localhost', '127.0.0.1', '[::1]'].map((host) => `http://${host}:${port}`) : [];
  });
  return [...checked.baseUrls.map((entry) => entry.url), ...servers];
}

/** Scheme, host and port. The names of this machine are one and the same. */
function originOf(address: unknown): string | undefined {
  const url = typeof address === 'string' ? parseAddress(address) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || !url.hostname) return undefined;
  const host = isLocalHost(url.hostname) && !url.hostname.endsWith('.localhost') ? 'localhost' : url.hostname;
  return `${url.protocol}//${host}:${url.port || (url.protocol === 'https:' ? 443 : 80)}`;
}

const STATIC_FILE = /\.(c?js|mjs|jsx|tsx?|vue|svelte|css|s[ac]ss|less|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp[34]|webm|ogg|wav|wasm|html?|webmanifest)$/i;
/** What development servers and Next.js serve their files under. */
const STATIC_FOLDER = /(^|\/)(node_modules|@vite|@fs|@id|_next\/static|_next\/image)(\/|$)/;
const STATIC_TYPE = /^(image|font|audio|video)\/|^text\/css|javascript|ecmascript/i;

function isStatic(method: string, path: string, response: any): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const type = typeof response?.contentType === 'string' ? response.contentType : '';
  // A page that is asked for is HTML. A form that is sent may answer with a page, and is a call.
  return STATIC_FILE.test(path) || STATIC_FOLDER.test(path) || STATIC_TYPE.test(type) || /^text\/html/i.test(type);
}

interface Route {
  template: string;
  methods: SpecDoc['paths'][string];
  parts: (string | RegExp)[];
  /** How much of it is written out. */
  score: number;
}

/** The spec's paths, made ready once: there are many calls. */
function router(spec: SpecDoc) {
  const byLength = new Map<number, Route[]>();
  /** The words the spec writes itself in a path. Only these stay of a path it does not have. */
  const literals = new Set<string>();
  for (const [template, methods] of Object.entries(spec.paths)) {
    let score = 0;
    const parts = segmentsOf(template).map((part) => {
      if (!part.includes('{')) {
        literals.add(part);
        score += 1000;
        return part;
      }
      const written = part.split(/\{[^{}]*\}/).map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      score += written.join('').length;
      return new RegExp(`^${written.join('.+?')}$`);
    });
    const routes = byLength.get(parts.length) ?? [];
    routes.push({ template, methods, parts, score });
    byLength.set(parts.length, routes);
  }
  // The most literal first.
  for (const routes of byLength.values()) routes.sort((a, b) => b.score - a.score || byText(a.template, b.template));

  return {
    /** The path of the spec that a call was to, one that has the method before one that only fits. */
    find(method: string, path: string): Route | undefined {
      const segments = segmentsOf(path).map((segment) => {
        try {
          return decodeURIComponent(segment);
        } catch {
          return segment;
        }
      });
      let other: Route | undefined;
      for (const route of byLength.get(segments.length) ?? []) {
        const fits = route.parts.every((part, i) => (typeof part === 'string' ? part === segments[i] : part.test(segments[i]!)));
        if (!fits) continue;
        if (Object.hasOwn(route.methods, method)) return route;
        other ??= route;
      }
      return other;
    },
    unknown: (path: string) => `/${segmentsOf(path).map((segment) => (literals.has(segment) ? segment : '{value}')).join('/')}`,
  };
}

/** Every schema a value at one place can be of, with `$ref`, `allOf`, `oneOf` and `anyOf` taken apart. */
function flatten(spec: SpecDoc, given: (Schema | undefined)[]): Schema[] {
  const found = new Set<Schema>();
  const named = spec.components?.schemas ?? spec.definitions ?? {};
  // A list of what is still to be looked at, and no recursion: a chain of `$ref` can be very long.
  const waiting = [...given];
  while (waiting.length) {
    const schema = waiting.pop();
    if (!schema || typeof schema !== 'object' || found.has(schema)) continue;
    found.add(schema);
    if (schema.$ref) {
      const name = schema.$ref.slice(schema.$ref.lastIndexOf('/') + 1);
      if (Object.hasOwn(named, name)) waiting.push(named[name]);
    }
    for (const inner of [...(schema.allOf ?? []), ...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) waiting.push(inner);
  }
  return [...found];
}

interface Names {
  fields: Set<string>;
  /** By pointer and value, so that each is there once. */
  enums: Map<string, EnumValue>;
}

/**
 * Walks a value along its schemas. A key is taken only if a schema has a property of that name, and a value only if a
 * schema of that very place lists it. `asText` is for forms, where everything arrives as a string.
 */
function walk(spec: SpecDoc, value: unknown, given: (Schema | undefined)[], pointer: string, out: Names, asText = false, depth = 0): void {
  if (depth > 30 || pointer.length > LIMIT) return;
  const schemas = flatten(spec, given);
  if (!schemas.length) return;
  // A form sends a list of one as its one value. It only goes down, so that a list of lists of itself ends.
  if (asText && typeof value === 'string' && schemas.some((s) => s.items)) {
    walk(spec, value, schemas.map((s) => s.items), `${pointer}/*`, out, asText, depth + 1);
  }
  if (Array.isArray(value)) {
    const items = schemas.map((s) => s.items);
    for (const item of value) walk(spec, item, items, `${pointer}/*`, out, asText, depth + 1);
  } else if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      const properties = schemas.flatMap((s) => (s.properties && Object.hasOwn(s.properties, key) ? [s.properties[key]] : []));
      if (!properties.length || !safeName(key)) continue;
      const at = `${pointer}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;
      if (at.length > LIMIT) continue;
      out.fields.add(at);
      walk(spec, inner, properties, at, out, asText, depth + 1);
    }
  } else {
    for (const listed of schemas.flatMap((s) => s.enum ?? [])) {
      if (safeValue(listed) && value !== '***' && (asText ? String(listed) === value : listed === value)) {
        out.enums.set(JSON.stringify([pointer, listed]), { pointer, value: listed });
      }
    }
  }
}

function take(spec: SpecDoc, payload: any, schemas: (Schema | undefined)[], formFields: Parameter[], out: Names): void {
  if (payload?.kind === 'JSON' && typeof payload.jsonBody === 'string') {
    let body: unknown;
    try {
      body = JSON.parse(payload.jsonBody);
    } catch {
      return; // Cut off, or not JSON after all.
    }
    walk(spec, body, schemas, '', out);
  } else if (payload?.kind === 'FORM_URLENCODED' && payload.formFields && typeof payload.formFields === 'object') {
    // Swagger 2 lists the fields of a form as parameters.
    const listed: Schema = { properties: Object.fromEntries(formFields.map((p) => [p.name, p])) };
    walk(spec, payload.formFields, [...schemas, listed], '', out, true);
  }
}

/** The names of the query that the spec declares for the operation. */
function queryNames(parameters: Parameter[], query: string[]): string[] {
  return parameters
    .filter((p) => p.in === 'query' && safeName(p.name))
    .filter((p) => query.some((key) => key === p.name || key === `${p.name}[]` || (p.schema?.type === 'object' && key.startsWith(`${p.name}[`))))
    .map((p) => p.name);
}

interface Group {
  method: string;
  path: string;
  status: number;
  mocked: boolean;
  count: number;
  tests: Set<string>;
  query: Set<string>;
  request: Names;
  response: Names;
}

const TEST_ID = /^[0-9a-f]{10,64}-[0-9a-f]{10,64}$/;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (values: Iterable<string>) => [...values].sort(byText);
const sortedEnums = (enums: Names['enums']) => sorted(enums.keys()).map((key) => enums.get(key)!);
const none = (): Names => ({ fields: new Set(), enums: new Map() });

export function stripCallsCounted(raw: Iterable<Upload>, spec: SpecDoc | null, origins: string[]): { calls: ApiCall[]; dropped: Dropped } {
  const app = new Set(origins.flatMap((origin) => originOf(origin) ?? []));
  const dropped: Dropped = { otherOrigin: 0, unknownOrigin: 0, staticFile: 0, unreadable: 0 };
  const groups = new Map<string, Group>();
  const routes = spec && router(spec);
  for (const upload of raw) {
    const test = upload.coverageChimpTestId;
    for (const interaction of Array.isArray(upload.interactions) ? upload.interactions : []) {
      const i = (interaction ?? {}) as Record<string, any>;
      const method = typeof i.httpMethod === 'string' ? i.httpMethod.toLowerCase() : '';
      const status: unknown = i.responseCode;
      if (typeof i.endpoint !== 'string' || !METHODS.includes(method) || !Number.isInteger(status) || (status as number) < 100 || (status as number) > 599) {
        dropped.unreadable++;
        continue;
      }
      // A later reporter may send the whole address as the endpoint.
      const whole = /^https?:\/\//i.test(i.endpoint) ? parseAddress(i.endpoint) : undefined;
      const origin = originOf(i.origin ?? whole?.origin);
      if (!origin || !app.has(origin)) {
        dropped[origin ? 'otherOrigin' : 'unknownOrigin']++;
        continue;
      }
      const [before = '', query = ''] = (whole ? whole.pathname + whole.search : i.endpoint).split('#')[0]!.split(/\?(.*)/s);
      const found = routes?.find(method, before);
      const operation = found && Object.hasOwn(found.methods, method) ? found.methods[method] : undefined;
      if (!operation && isStatic(method.toUpperCase(), before, i.responsePayload)) {
        dropped.staticFile++;
        continue;
      }
      const path = found ? found.template : routes ? routes.unknown(before) : templatePath(before);
      if (path.length > LIMIT) {
        dropped.unreadable++;
        continue;
      }
      const mocked = i.interactionType === 'MOCKED';
      const key = JSON.stringify([path, method, status, mocked]);
      let group = groups.get(key);
      if (!group) {
        group = { method: method.toUpperCase(), path, status: status as number, mocked, count: 0, tests: new Set(), query: new Set(), request: none(), response: none() };
        groups.set(key, group);
      }
      group.count++;
      if (typeof test === 'string' && TEST_ID.test(test)) group.tests.add(test);
      if (!operation) continue;

      const parameters = operation.parameters ?? [];
      const asked = [...new URLSearchParams(query).keys(), ...Object.keys(i.queryParams ?? {})];
      for (const name of queryNames(parameters, asked)) group.query.add(name);
      const bodies = (body: { content?: Record<string, { schema?: Schema }>; schema?: Schema } | undefined) => [
        body?.schema,
        ...Object.values(body?.content ?? {}).map((media) => media.schema),
      ];
      take(
        spec!,
        i.requestPayload,
        [...bodies(operation.requestBody), ...parameters.filter((p) => p.in === 'body').map((p) => p.schema)],
        parameters.filter((p) => p.in === 'formData'),
        group.request,
      );
      const responses = operation.responses ?? {};
      const declared = [String(status), `${String(status)[0]}XX`, 'default'].find((code) => Object.hasOwn(responses, code));
      if (declared) take(spec!, i.responsePayload, bodies(responses[declared]), [], group.response);
    }
  }
  const calls = [...groups.values()]
    .sort((a, b) => byText(a.path, b.path) || byText(a.method, b.method) || a.status - b.status || Number(a.mocked) - Number(b.mocked))
    .map(({ method, path, status, mocked, count, tests, query, request, response }) => ({
      method,
      path,
      status,
      mocked,
      tests: sorted(tests),
      count,
      requestFields: sorted(request.fields),
      requestEnums: sortedEnums(request.enums),
      queryParams: sorted(query),
      responseFields: sorted(response.fields),
      responseEnums: sortedEnums(response.enums),
    }));
  return { calls, dropped };
}

export function stripCalls(raw: Iterable<Upload>, spec: SpecDoc | null, origins: string[]): ApiCall[] {
  return stripCallsCounted(raw, spec, origins).calls;
}

export type ApiResult =
  | { status: 'measured'; calls: ApiCall[]; dropped: Dropped }
  | { status: 'not_measured'; reason: string };

/** What the report may say of API calls. An empty list means the tests made none, so nothing else may give one. */
export function apiResult(capture: ApiCapture, raw: Iterable<Upload>, spec: SpecDoc | null, origins: string[]): ApiResult {
  if (capture.status !== 'measured') return capture;
  const { calls, dropped } = stripCallsCounted(raw, spec, origins);
  const { unknownOrigin, unreadable } = dropped;
  if (!calls.length && (unknownOrigin || unreadable)) {
    return {
      status: 'not_measured',
      reason:
        `No captured API call can be reported: ${unknownOrigin} did not say where they went and ` +
        `${unreadable} could not be read.`,
    };
  }
  return { status: 'measured', calls, dropped };
}
