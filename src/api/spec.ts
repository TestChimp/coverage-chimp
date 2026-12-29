/**
 * What is kept of an OpenAPI or Swagger document: paths, methods, parameters, field names, types, formats, required,
 * status codes and enums. Everything is copied by name into a new document, so whatever is not asked for stays behind.
 */
import path from 'node:path';
import { looksSensitive, segmentsOf, templatePath } from './paths.ts';

export type Scalar = string | number | boolean | null;

export interface Schema {
  $ref?: string;
  type?: string | string[];
  format?: string;
  required?: string[];
  enum?: Scalar[];
  properties?: Record<string, Schema>;
  items?: Schema;
  additionalProperties?: Schema | boolean;
  allOf?: Schema[];
  oneOf?: Schema[];
  anyOf?: Schema[];
}

export interface Parameter extends Schema {
  name: string;
  in: string;
  schema?: Schema;
  /** As written in the spec, `required` of a parameter is a boolean. */
  required?: any;
}

interface Body {
  content?: Record<string, { schema?: Schema }>;
  /** Swagger 2 */
  schema?: Schema;
}

export interface Operation {
  parameters?: Parameter[];
  requestBody?: Body & { required?: boolean };
  responses?: Record<string, Body>;
}

export interface SpecDoc {
  openapi?: string;
  swagger?: string;
  paths: Record<string, Record<string, Operation>>;
  components?: { schemas: Record<string, Schema> };
  definitions?: Record<string, Schema>;
}

export const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
const PLACES = ['path', 'query', 'header', 'cookie', 'body', 'formData'];
const TYPES = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null', 'file'];
const MAX_LENGTH = 500;
/** Those of OpenAPI and JSON Schema. A format can be any text, so no other is kept. */
const FORMATS = new Set(
  `date date-time time duration email idn-email hostname idn-hostname ipv4 ipv6 uri uri-reference iri iri-reference
  uri-template url uuid json-pointer relative-json-pointer regex int32 int64 float double byte binary password`.split(/\s+/),
);
const MEDIA_TYPES = new Set(
  `application/json application/xml text/xml application/x-www-form-urlencoded multipart/form-data multipart/mixed
  text/plain text/csv text/html application/octet-stream */*`.split(/\s+/),
);

/** Type and subtype, when it is a known one. The rest of a media type can name a company or its product. */
function mediaType(written: string): string {
  const type = written.split(';')[0]!.trim().toLowerCase();
  const suffix = /\+(json|xml)$/.exec(type)?.[1];
  if (suffix) return `application/${suffix}`;
  return MEDIA_TYPES.has(type) ? type : 'application/other';
}
/**
 * A few lines can stand for more than any machine can walk, with anchors that hold themselves or each other, and all
 * of this runs without a pause. Past any of these the whole spec is not used.
 */
/** Schemas written inside one another. A `$ref` starts again: what it points at is read on its own. */
const MAX_DEPTH = 40;
const MAX_NODES = 500_000;
const MAX_MS = 5000;

export class SpecLimit extends Error {}

type Node = Record<string, any>;

const isNode = (value: unknown): value is Node => !!value && typeof value === 'object' && !Array.isArray(value);
const entries = (value: unknown): [string, any][] => (isNode(value) ? Object.entries(value) : []);
const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const own = (node: Node, key: string) => (Object.hasOwn(node, key) ? node[key] : undefined);

export function safeName(name: unknown): name is string {
  return typeof name === 'string' && !!name && name.length <= 200 && name !== '__proto__' && !looksSensitive(name);
}

export function safeValue(value: unknown): value is Scalar {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !looksSensitive(String(value));
  return typeof value === 'string' && value.length <= MAX_LENGTH && !looksSensitive(value);
}

const IDENTIFIER = /^[A-Za-z0-9_]{1,40}$/;

/** A path key's parameters by their names, with what each is called in the report. */
function paramNames(template: string): Map<string, string> {
  return new Map(
    [...template.matchAll(/\{([^{}]*)\}/g)].map(([, name = ''], i) => [
      name,
      IDENTIFIER.test(name) && !looksSensitive(name) ? name : `param${i + 1}`,
    ]),
  );
}

/** A segment of a path key. Braces that are not a pair make the whole of it unknown. */
function templateSegment(segment: string, names: Map<string, string>): string {
  const written = segment.split(/\{[^{}]*\}/);
  if (written.some((text) => /[{}]/.test(text) || looksSensitive(text))) return '{id}';
  return segment.replace(/\{([^{}]*)\}/g, (_, name: string) => `{${names.get(name)}}`);
}

interface At {
  node: unknown;
  file: string;
}

/**
 * `read` gives the parsed content of a file of the same commit, by its path from the repo root. A `$ref` to anything
 * else is left empty: nothing is ever fetched.
 */
export function buildSpec(rootFile: string, read: (file: string) => unknown): SpecDoc | null {
  const root = read(rootFile);
  if (!isNode(root) || !isNode(root.paths)) return null;
  const version = String(root.openapi ?? root.swagger ?? '');
  if (!/^\d+(\.\d+){0,2}$/.test(version)) return null;
  const doc = root;
  const swagger = root.openapi === undefined;
  const prefix = swagger ? '#/definitions/' : '#/components/schemas/';

  let nodes = 0;
  const deadline = Date.now() + MAX_MS;
  function spend(count = 1): void {
    const before = nodes;
    nodes += count;
    // The clock is only looked at now and then.
    if (nodes > MAX_NODES || (before >> 10 !== nodes >> 10 && Date.now() > deadline)) throw new SpecLimit();
  }

  /** Where a `$ref` points, or nothing when it is not inside the repo. */
  function target(ref: unknown, file: string): { file: string; pointer: string[]; node: unknown } | undefined {
    if (typeof ref !== 'string') return undefined;
    const [location = '', fragment = ''] = ref.split('#', 2);
    // A scheme, `//host` or a path of this machine.
    if (/^[a-z][a-z0-9+.-]*:|^[\\/]/i.test(location)) return undefined;
    let to = file;
    let pointer: string[];
    try {
      if (location) to = path.posix.join(path.posix.dirname(file), decodeURIComponent(location));
      pointer = fragment
        .split('/')
        .slice(1)
        .map((part) => decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~'));
    } catch {
      return undefined;
    }
    if (to === '..' || to.startsWith('../')) return undefined;
    let node: any = to === rootFile ? root : read(to);
    for (const part of pointer) node = node && typeof node === 'object' ? own(node, part) : undefined;
    return isNode(node) ? { file: to, pointer, node } : undefined;
  }

  /** Follows the `$ref`s of anything that is not a schema, which is written out in place. */
  function follow(node: unknown, file: string): At {
    const seen = new Set<unknown>();
    while (isNode(node) && '$ref' in node) {
      if (seen.has(node)) return { node: undefined, file };
      seen.add(node);
      spend();
      const found = target(node.$ref, file);
      if (!found) return { node: undefined, file };
      ({ node, file } = found);
    }
    return { node, file };
  }

  const names = new Map<string, string>();
  let numbered = 0;
  const schemas: Record<string, Schema> = {};
  /** Schemas that are pointed at and not yet read, so that a long chain of models does not nest. */
  const waiting: { name: string; node: unknown; file: string }[] = [];

  /** A schema that is pointed at is read and kept once, so that one that contains itself ends. */
  function shared(ref: unknown, file: string): Schema {
    const found = target(ref, file);
    if (!found) return {};
    const key = `${found.file}#${JSON.stringify(found.pointer)}`;
    let name = names.get(key);
    if (name === undefined) {
      // The name of a file is not a name of the spec's, and can be anything: such a schema is numbered.
      const wanted = found.pointer.at(-1);
      if (wanted !== undefined && /^[A-Za-z_][\w.-]{0,80}$/.test(wanted) && safeName(wanted)) {
        name = wanted;
        for (let i = 2; Object.hasOwn(schemas, name); i++) name = `${wanted}_${i}`;
      } else {
        do name = `Schema_${++numbered}`;
        while (Object.hasOwn(schemas, name));
      }
      names.set(key, name);
      schemas[name] = {};
      waiting.push({ name, node: found.node, file: found.file });
    }
    return { $ref: prefix + name };
  }

  function schema(node: unknown, file: string, depth: number): Schema {
    spend();
    if (!isNode(node)) return {};
    if (depth > MAX_DEPTH) throw new SpecLimit();
    spend([node.type, node.enum, node.required, node.allOf, node.oneOf, node.anyOf].reduce((n, v) => n + list(v).length, 0));
    const out: Schema = '$ref' in node ? shared(node.$ref, file) : {};
    const inner = (value: unknown) => schema(value, file, depth + 1);
    const types = list(node.type).filter((t) => TYPES.includes(t));
    if (TYPES.includes(node.type)) out.type = node.type;
    else if (types.length) out.type = types;
    if (typeof node.format === 'string' && FORMATS.has(node.format)) out.format = node.format;
    const values = (Array.isArray(node.enum) ? node.enum : 'const' in node ? [node.const] : []).filter(safeValue);
    if (values.length) out.enum = values;
    if (isNode(node.properties)) {
      out.properties = {};
      for (const [name, value] of Object.entries(node.properties)) if (safeName(name)) out.properties[name] = inner(value);
    }
    const required = list(node.required).filter((name) => safeName(name) && Object.hasOwn(out.properties ?? {}, name));
    if (required.length) out.required = required;
    if (isNode(node.items)) out.items = inner(node.items);
    if (typeof node.additionalProperties === 'boolean') out.additionalProperties = node.additionalProperties;
    else if (isNode(node.additionalProperties)) out.additionalProperties = inner(node.additionalProperties);
    for (const key of ['allOf', 'oneOf', 'anyOf'] as const) if (Array.isArray(node[key])) out[key] = node[key].map(inner);
    return out;
  }

  function parameter(given: unknown, from: string, inPath: Map<string, string>): Parameter | undefined {
    spend();
    const { node, file } = follow(given, from);
    if (!isNode(node) || !PLACES.includes(node.in) || !safeName(node.name)) return undefined;
    // Called as in the path. One that is no identifier and not in the path has no number, and is left out.
    const name = node.in !== 'path' ? node.name : (inPath.get(node.name) ?? (IDENTIFIER.test(node.name) ? node.name : undefined));
    if (name === undefined) return undefined;
    // Swagger 2 puts the type and enum on the parameter itself.
    const { required: _required, properties: _properties, ...inline } = schema(node, file, 0);
    return {
      name,
      in: node.in,
      ...(typeof node.required === 'boolean' && { required: node.required }),
      ...inline,
      ...(isNode(node.schema) && { schema: schema(node.schema, file, 0) }),
    };
  }

  function body(given: unknown, from: string): (Body & { required?: boolean }) | undefined {
    const { node, file } = follow(given, from);
    if (!isNode(node)) return undefined;
    const content: NonNullable<Body['content']> = {};
    spend(entries(node.content).length);
    for (const [written, media] of entries(node.content)) {
      const type = mediaType(written);
      const before = content[type]?.schema;
      const found = isNode(media) && isNode(media.schema) ? schema(media.schema, file, 0) : undefined;
      const both = before && found ? { oneOf: [before, found] } : (found ?? before);
      content[type] = both ? { schema: both } : {};
    }
    return {
      ...(typeof node.required === 'boolean' && { required: node.required }),
      ...(isNode(node.content) && { content }),
      ...(isNode(node.schema) && { schema: schema(node.schema, file, 0) }),
    };
  }

  function operation(node: Node, file: string, common: unknown[], inPath: Map<string, string>): Operation {
    spend(list(node.parameters).length + common.length + entries(node.responses).length);
    const parameters = new Map<string, Parameter>();
    // Those of the operation replace those of its path.
    for (const [given, from] of [...common.map((p) => [p, file]), ...list(node.parameters).map((p) => [p, file])]) {
      const found = parameter(given, from as string, inPath);
      if (found) parameters.set(`${found.in}\n${found.name}`, found);
    }
    const responses: Record<string, Body> = {};
    for (const [status, response] of entries(node.responses)) {
      if (/^([1-5]\d\d|[1-5]XX|default)$/.test(status)) responses[status] = body(response, file) ?? {};
    }
    const request = body(node.requestBody, file);
    return {
      ...(parameters.size && { parameters: [...parameters.values()] }),
      ...(request && { requestBody: request }),
      responses,
    };
  }

  /**
   * The path part of where the server is, which paths are relative to. Only used when there is just one. A server
   * address can name a customer or hold a key, so only words of an API stay, and never the host.
   */
  function basePath(): string {
    const addresses = swagger ? [doc.basePath] : list(doc.servers).map((s) => s?.url);
    const bases = new Set(
      addresses.map((address) => {
        if (typeof address !== 'string') return '';
        let rest = address.split(/[?#]/)[0]!.replace(/^([a-z][a-z0-9+.-]*:)?\/\/[^/]*/i, '');
        // A host written without a scheme.
        if (rest === address.split(/[?#]/)[0]) rest = rest.replace(/^[^/]*[.:][^/]*/, '');
        const parts = segmentsOf(rest).filter((part) => part !== '.' && part !== '..');
        return parts.length ? templatePath(parts.join('/')) : '';
      }),
    );
    return bases.size === 1 ? [...bases][0]! : '';
  }

  const base = basePath();
  const paths: SpecDoc['paths'] = {};
  for (const [template, given] of Object.entries(root.paths)) {
    if (!template.startsWith('/') || /[?#]/.test(template) || template.length > MAX_LENGTH) continue;
    const { node, file } = follow(given, rootFile);
    if (!isNode(node)) continue;
    const operations: Record<string, Operation> = {};
    const names = paramNames(template);
    for (const method of METHODS) {
      if (isNode(node[method])) operations[method] = operation(node[method], file, list(node.parameters), names);
    }
    const key = `${base}/${segmentsOf(template).map((part) => templateSegment(part, names)).join('/')}`;
    // Two paths can come out the same.
    paths[key] = { ...operations, ...paths[key] };
  }
  // Grows while it is gone through, as one model points at the next.
  for (let i = 0; i < waiting.length; i++) {
    const { name, node, file } = waiting[i]!;
    schemas[name] = schema(node, file, 0);
  }
  return {
    ...(swagger ? { swagger: version } : { openapi: version }),
    paths,
    ...(Object.keys(schemas).length && (swagger ? { definitions: schemas } : { components: { schemas } })),
  };
}
