/** The limits of a bundle, checked before it is written or sent, and a check of a bundle against its schema. */
import { gzipSync } from 'node:zlib';
import { CliError } from '../errors.ts';
import type { Bundle } from './build.ts';
import { lastPassOver } from './scrub.ts';

export const LIMITS = {
  gzippedBytes: 10 * 1024 * 1024,
  plainBytes: 100 * 1024 * 1024,
  functions: 50_000,
  operations: 5_000,
  specVersions: 30,
  text: 500,
};

const tooBig = (limit: string) => new CliError(`The report is over a limit, so it was not written: ${limit}.`, 1);
const count = (n: number) => n.toLocaleString('en-US');
const megabytes = (bytes: number) => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;

/** The bundle as the text that is written: after the last pass over its strings, and every limit. */
export function serialize(built: Bundle, limits = LIMITS): string {
  let bundle: Bundle;
  try {
    bundle = lastPassOver(built);
  } catch (error) {
    if (error instanceof RangeError) throw tooWide();
    throw error;
  }
  const functions = bundle.code.functions.length;
  if (functions > limits.functions) throw tooBig(`at most ${count(limits.functions)} functions (this has ${count(functions)})`);
  const operations = new Set(bundle.api.calls.map((c) => `${c.method} ${c.path}`)).size;
  if (operations > limits.operations) throw tooBig(`at most ${count(limits.operations)} API operations (this has ${count(operations)})`);
  if (bundle.api.specs.length > limits.specVersions) throw tooBig(`at most ${limits.specVersions} spec versions`);
  // Spec documents are the one place a longer string may be.
  checkText({ ...bundle, api: { ...bundle.api, specs: bundle.api.specs.map(({ id }) => ({ id })) } }, limits.text);
  let text: string;
  try {
    text = JSON.stringify(bundle);
  } catch (error) {
    if (error instanceof RangeError) throw tooWide();
    throw error;
  }
  const plain = Buffer.byteLength(text);
  if (plain > limits.plainBytes) throw tooBig(`at most ${megabytes(limits.plainBytes)} (this is ${megabytes(plain)})`);
  const gzipped = gzipSync(text).length;
  if (gzipped > limits.gzippedBytes) {
    throw tooBig(`at most ${megabytes(limits.gzippedBytes)} gzipped (this is ${megabytes(gzipped)})`);
  }
  return text;
}

/** A spec or a set of calls can be so wide or deep that it cannot be written as JSON at all. */
export const tooWide = () =>
  tooBig(`the API spec or the captured calls are too wide or too deeply nested to fit in ${megabytes(LIMITS.plainBytes)} of JSON`);

function checkText(value: unknown, limit: number): void {
  if (typeof value === 'string') {
    if (value.length > limit) throw tooBig(`at most ${limit} characters in any name or value`);
  } else if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) checkText(inner, limit);
  }
}

type Schema = Record<string, any>;

/** What does not match, for the few keywords that `schema/bundle.v1.json` uses. */
export function schemaErrors(value: unknown, schema: Schema, root: Schema = schema, at = '$'): string[] {
  if (schema.$ref) return schemaErrors(value, root.$defs[schema.$ref.split('/').pop()!], root, at);
  if (schema.anyOf) {
    const all = (schema.anyOf as Schema[]).map((s) => schemaErrors(value, s, root, at));
    return all.some((e) => !e.length) ? [] : all.flat();
  }
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  const allowed: string[] = [schema.type ?? []].flat();
  if (allowed.length && !allowed.includes(type)) return [`${at}: ${type} where ${allowed.join(' or ')} is wanted`];
  if ('const' in schema && value !== schema.const) return [`${at}: not ${schema.const}`];
  if (schema.enum && !schema.enum.includes(value)) return [`${at}: not one of ${schema.enum.join(', ')}`];
  if (typeof value === 'string' && value.length > (schema.maxLength ?? Infinity)) return [`${at}: too long`];
  if (typeof value === 'number' && value < (schema.minimum ?? -Infinity)) return [`${at}: too small`];
  if (type === 'array' && schema.items) {
    return (value as unknown[]).flatMap((item, i) => schemaErrors(item, schema.items, root, `${at}[${i}]`));
  }
  if (type !== 'object' || !schema.properties) return [];
  const object = value as Record<string, unknown>;
  return [
    ...(schema.required ?? []).filter((key: string) => !(key in object)).map((key: string) => `${at}.${key}: missing`),
    ...Object.entries(object).flatMap(([key, inner]) =>
      schema.properties[key]
        ? schemaErrors(inner, schema.properties[key], root, `${at}.${key}`)
        : [`${at}.${key}: not in the schema`],
    ),
  ];
}
