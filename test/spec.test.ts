import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { loadSpecAt, readSpecAt } from '../src/api/gitSpec.ts';
import { stripCalls } from '../src/api/strip.ts';
import { git, tempDir } from './helpers.ts';

function repoWith(files: Record<string, string | object>): { dir: string; sha: string } {
  const dir = tempDir('chimp-spec');
  git(dir, 'init', '-q');
  const sha = commit(dir, files);
  return { dir, sha };
}

function commit(dir: string, files: Record<string, string | object>): string {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=toy', '-c', 'user.email=toy@example.invalid', 'commit', '-qm', 'spec');
  return git(dir, 'rev-parse', 'HEAD').trim();
}

const FULL = `
openapi: 3.0.3
info: { title: SECRET-TITLE, version: '1', contact: { email: SECRET-contact@corp.example } }
servers:
  - url: https://SECRET-host.corp.example/v2
x-internal: SECRET-extension
security: [{ SECRET-scheme: [] }]
tags: [{ name: SECRET-tag }]
paths:
  /users/{id}:
    summary: SECRET-summary
    parameters:
      - { name: id, in: path, required: true, description: SECRET-desc, schema: { type: string, format: uuid, example: SECRET-ex, pattern: SECRET-pattern } }
    post:
      operationId: SECRET-operation
      description: SECRET-desc
      parameters:
        - { name: view, in: query, schema: { type: string, enum: [full, short, 'bob@corp.example', '4111111111111111'], default: SECRET-default, x-note: SECRET-x } }
      requestBody:
        required: true
        description: SECRET-desc
        content:
          application/json:
            examples: { one: { value: SECRET-example } }
            schema:
              type: object
              title: SECRET-title
              required: [role, SECRET-not-a-property]
              properties:
                role: { type: string, enum: [admin, member], description: SECRET-desc }
                kind: { const: person }
                'who@corp.example': { type: string }
      responses:
        '200':
          description: SECRET-desc
          headers: { X-SECRET: { schema: { type: string } } }
          content:
            application/json:
              schema: { $ref: '#/components/schemas/User' }
components:
  schemas:
    User:
      type: object
      example: SECRET-example
      properties:
        friend: { $ref: '#/components/schemas/User' }
        status: { type: string, enum: [active] }
    Unused: { type: object, description: SECRET-unused }
  securitySchemes:
    SECRET-scheme: { type: apiKey, name: SECRET-header, in: header }
`;

test('a spec keeps its shape and nothing written for a reader', async () => {
  const { dir, sha } = repoWith({ 'api/openapi.yaml': FULL });
  const spec = await loadSpecAt(dir, sha, 'api/openapi.yaml');
  assert.deepEqual(JSON.parse(JSON.stringify(spec)), {
    openapi: '3.0.3',
    paths: {
      '/v2/users/{id}': {
        post: {
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'view', in: 'query', schema: { type: 'string', enum: ['full', 'short'] } },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['role'],
                  properties: { role: { type: 'string', enum: ['admin', 'member'] }, kind: { enum: ['person'] } },
                },
              },
            },
          },
          responses: { '200': { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } } },
        },
      },
    },
    components: {
      schemas: {
        User: {
          type: 'object',
          properties: { friend: { $ref: '#/components/schemas/User' }, status: { type: 'string', enum: ['active'] } },
        },
      },
    },
  });
  assert.doesNotMatch(JSON.stringify(spec), /SECRET|corp\.example|4111/);
});

test('local $ref files are read from the same commit, and remote or outside ones are not read', async () => {
  let asked = 0;
  const server = http.createServer((_, res) => (asked++, res.end('{"type":"object","properties":{"fetched":{}}}')));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const remote = `http://127.0.0.1:${(server.address() as any).port}/s.json`;
  const outside = tempDir('chimp-outside');
  fs.writeFileSync(path.join(outside, 'o.json'), '{"properties":{"outside":{}}}');
  const schema = (ref: string) => ({ content: { 'application/json': { schema: { $ref: ref } } } });
  const { dir, sha } = repoWith({
    'docs/api.json': {
      openapi: '3.1.0',
      paths: {
        '/a': { $ref: './paths/a.yaml' },
        '/b': {
          get: {
            responses: {
              '200': schema('../schemas/pet.yaml#/Pet'),
              '201': schema(remote),
              '202': schema(path.join(outside, 'o.json')),
              '203': schema(`../../${path.basename(outside)}/o.json`),
              '204': schema('./missing.yaml'),
              '205': schema(remote.replace('http:', '')),
              '206': schema('../schemas/link.yaml'),
            },
          },
        },
      },
    },
    'docs/paths/a.yaml': 'get:\n  responses:\n    "200": { $ref: "../responses.yaml#/Ok" }\n',
    'docs/responses.yaml': `Ok: ${JSON.stringify(schema('../schemas/pet.yaml#/Pet'))}`,
    'schemas/pet.yaml': 'Pet:\n  type: object\n  properties:\n    owner: { $ref: "#/Owner" }\nOwner:\n  type: object\n  properties:\n    pet: { $ref: "#/Pet" }\n',
  });
  fs.symlinkSync(path.join(outside, 'o.json'), path.join(dir, 'schemas', 'link.yaml'));
  const linked = commit(dir, {});
  // Changes after the commit are not seen.
  fs.writeFileSync(path.join(dir, 'schemas', 'pet.yaml'), 'Pet: { properties: { uncommitted: {} } }\n');
  const spec: any = await loadSpecAt(dir, linked, 'docs/api.json');
  server.close();
  const ref = { content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } } };
  const plain = JSON.parse(JSON.stringify(spec));
  assert.deepEqual(plain.paths['/a'].get.responses['200'], ref);
  const responses = plain.paths['/b'].get.responses;
  assert.deepEqual(responses['200'], ref);
  for (const status of ['201', '202', '203', '204', '205', '206']) {
    assert.deepEqual(responses[status], { content: { 'application/json': { schema: {} } } }, status);
  }
  assert.deepEqual(plain.components.schemas, {
    Pet: { type: 'object', properties: { owner: { $ref: '#/components/schemas/Owner' } } },
    Owner: { type: 'object', properties: { pet: { $ref: '#/components/schemas/Pet' } } },
  });
  assert.equal(asked, 0);
  assert.notEqual(sha, linked);
});

test('a Swagger 2 spec keeps its form, with the base path put on the paths', async () => {
  const { dir, sha } = repoWith({
    'swagger.json': {
      swagger: '2.0',
      host: 'SECRET.corp.example',
      basePath: '/api',
      info: { title: 'SECRET' },
      paths: {
        '/pets': {
          post: {
            parameters: [
              { name: 'body', in: 'body', schema: { $ref: '#/definitions/Pet' } },
              { name: 'kind', in: 'query', type: 'string', enum: ['cat'], description: 'SECRET' },
            ],
            responses: { '200': { description: 'SECRET', schema: { type: 'array', items: { $ref: '#/definitions/Pet' } } } },
          },
        },
      },
      definitions: { Pet: { properties: { name: { type: 'string' } } } },
    },
  });
  const spec: any = JSON.parse(JSON.stringify(await loadSpecAt(dir, sha, 'swagger.json')));
  assert.equal(spec.swagger, '2.0');
  assert.deepEqual(spec.paths['/api/pets'].post.parameters, [
    { name: 'body', in: 'body', schema: { $ref: '#/definitions/Pet' } },
    { name: 'kind', in: 'query', type: 'string', enum: ['cat'] },
  ]);
  assert.deepEqual(spec.definitions, { Pet: { properties: { name: { type: 'string' } } } });
  assert.doesNotMatch(JSON.stringify(spec), /SECRET/);
});

test('no spec is null: missing file, not a spec, unreadable, bad commit or a path outside the repo', async () => {
  const { dir, sha } = repoWith({ 'a.json': '{"name":"x"}', 'b.yaml': ': : [', 'ok.json': { openapi: '3.0.0', paths: {} } });
  for (const file of ['none.yaml', 'a.json', 'b.yaml', '../ok.json', '/etc/passwd', '']) {
    assert.equal(await loadSpecAt(dir, sha, file), null, file);
  }
  assert.equal(await loadSpecAt(dir, '0'.repeat(40), 'ok.json'), null);
  assert.equal(await loadSpecAt(dir, '--output=x', 'ok.json'), null);
  assert.ok(await loadSpecAt(dir, sha, 'ok.json'));
  assert.ok(await loadSpecAt(dir, 'HEAD', './ok.json'));
});

async function specOf(spec: object | string): Promise<any> {
  const { dir, sha } = repoWith({ 'openapi.yaml': spec });
  return JSON.parse(JSON.stringify(await loadSpecAt(dir, sha, 'openapi.yaml')));
}

const served = async (servers: string[], paths = ['/hosts']) =>
  Object.keys(
    (await specOf({ openapi: '3.0.0', servers: servers.map((url) => ({ url })), paths: Object.fromEntries(paths.map((p) => [p, {}])) })).paths,
  );

test('of where a server is, no host stays and only words of an API stay of its path', async () => {
  assert.deepEqual(await served(['https://u:pw@h/tenants/john-smith/k/ZqXwVuTsRqPoNm']), ['/tenants/{id}/{id}/{id}/hosts']);
  assert.deepEqual(await served(['https://{tenant}.example.com/api/v1']), ['/api/v1/hosts']);
  assert.deepEqual(await served(['/api/{customer}']), ['/api/{id}/hosts']);
  assert.deepEqual(await served(['jane.example.com:8443/api']), ['/api/hosts']);
  const swagger = await specOf({ swagger: '2.0', basePath: '/acme-corp/api', paths: { '/hosts': {} } });
  assert.deepEqual(Object.keys(swagger.paths), ['/{id}/api/hosts']);
});

test('of a path of the spec, a name that is no identifier becomes {param} and a flagged part {id}', async () => {
  const paths = [
    '/a/{jane.roe@x.com}',
    '/t/john-smith/x/{a@b.co}',
    '/b/{user_id}/{john-smith}/{' + 'n'.repeat(41) + '}/{AKIAIOSFODNN7EXAMPLE}',
    '/hosts/10.0.0.1',
    '/mail/jane@corp.example/{id}',
    '/broken/{a{b}}',
    '/files/report-{year}.csv',
  ];
  assert.deepEqual(await served([], paths), [
    '/a/{param1}',
    '/t/john-smith/x/{param1}',
    '/b/{user_id}/{param2}/{param3}/{param4}',
    '/hosts/{id}',
    '/mail/{id}/{id}',
    '/broken/{id}',
    '/files/report-{year}.csv',
  ]);
  const spec = await specOf({
    openapi: '3.0.0',
    paths: {
      '/u/{john-smith}': { get: { parameters: [{ name: 'john-smith', in: 'path' }] } },
      '/h/10.0.0.1': { get: {} },
      '/h/10.0.0.2': { post: {} },
    },
  });
  assert.doesNotMatch(JSON.stringify(spec), /john|10\.0/);
  // Paths that come out the same keep the operations of both.
  assert.deepEqual(Object.keys(spec.paths['/h/{id}']).sort(), ['get', 'post']);
});

const lol = (previous: string) => `[${Array(9).fill(previous).join(', ')}]`;
const laughs = ['a0: &a0 ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]']
  .concat(Array.from({ length: 9 }, (_, i) => `a${i + 1}: &a${i + 1} ${lol(`*a${i}`)}`))
  .join('\n');
const merged = ['m0: &m0 {type: object}']
  .concat(Array.from({ length: 30 }, (_, i) => `m${i + 1}: &m${i + 1} {<<: ${lol(`*m${i}`)}}`))
  .join('\n');
const answer = (schema: string) => `paths:\n  /a: {get: {responses: {'200': {content: {application/json: {schema: ${schema}}}}}}}\n`;

const HOSTILE: [string, Record<string, string>][] = [
  [
    'a small recursive spec',
    { 'openapi.yaml': `openapi: 3.0.0\nx: &a {type: object, properties: {x: *a, y: *a}}\n${answer('&b {properties: {p: *b, q: *b}}')}` },
  ],
  ['a billion laughs', { 'openapi.yaml': `openapi: 3.0.0\n${laughs}\n${answer('{enum: *a9}')}` }],
  ['a billion laughs of merge keys', { 'openapi.yaml': `openapi: 3.0.0\n${merged}\n${answer('*m30')}` }],
  ['aliases that fan out in a schema', { 'openapi.yaml': `openapi: 3.0.0\nx0: &s0 {type: string}\n${Array.from({ length: 30 }, (_, i) => `x${i + 1}: &s${i + 1} {properties: {a: *s${i}, b: *s${i}}}`).join('\n')}\n${answer('*s30')}` }],
  ['a referenced file that is recursive', { 'openapi.yaml': `openapi: 3.0.0\n${answer('{$ref: "./s.yaml"}')}`, 's.yaml': '&a {properties: {p: *a, q: *a}}' }],
  ['a version that is no string', { 'openapi.yaml': 'openapi: {toString: 1}\npaths: {}\n' }],
];

for (const [what, files] of HOSTILE) {
  test(`${what} is no spec, said with a reason, in under 2 seconds`, async () => {
    const { dir, sha } = repoWith(files);
    const file = Object.keys(files)[0]!;
    const started = Date.now();
    const result = await readSpecAt(dir, sha, file);
    assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
    assert.equal(result.spec, null);
    assert.match(result.spec === null ? result.reason : '', /too large or recursive|could not be read/);
    assert.equal(await loadSpecAt(dir, sha, file), null);
  });
}

test('a spec that uses anchors as usual is read, and a missing one says why', async () => {
  const { dir, sha } = repoWith({
    'openapi.yaml': `openapi: 3.0.0\nx: &name {type: string}\n${answer('{properties: {a: *name, b: *name}}')}`,
  });
  const result: any = await readSpecAt(dir, sha, 'openapi.yaml');
  assert.deepEqual(Object.keys(result.spec.paths['/a'].get.responses['200'].content['application/json'].schema.properties), ['a', 'b']);
  assert.deepEqual(await readSpecAt(dir, sha, 'none.yaml'), { spec: null, reason: 'The spec could not be read at this commit.' });
});

test('a format or a media type that the value filter takes is left out', async () => {
  const content = { 'application/vnd.ghp_abc+json': {}, 'application/json': { schema: { format: 'xoxb-ab' } } };
  const spec = await specOf({ openapi: '3.0.0', paths: { '/a': { get: { responses: { '200': { content } } } } } });
  assert.deepEqual(spec.paths['/a'].get.responses['200'], { content: { 'application/json': { schema: {} } } });
});

/** Models `M0` to `Mn-1`, each with properties that point at those `links` gives, and a path that answers `M0`. */
function models(count: number, links: (i: number) => number[]) {
  const schema = (i: number) => ({
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['model'] },
      ...Object.fromEntries(links(i).map((to, n) => [`next${n}`, { $ref: `#/components/schemas/M${to}` }])),
    },
  });
  const content = { 'application/json': { schema: { $ref: '#/components/schemas/M0' } } };
  return {
    openapi: '3.0.0',
    paths: { '/a': { get: { responses: { '200': { content } } } } },
    components: { schemas: Object.fromEntries(Array.from({ length: count }, (_, i) => [`M${i}`, schema(i)])) },
  };
}

/** The same numbers every time. */
const random = (i: number, n: number, count: number) => ((i * 7919 + n * 104729 + 13) % 1_000_003) % count;

for (const [what, count, links] of [
  ['a chain of 150 models', 150, (i: number) => (i < 149 ? [i + 1] : [])],
  ['400 models that each point at three others', 400, (i: number) => [(i + 1) % 400, random(i, 1, 400), random(i, 2, 400)]],
  ['a chain of 20,000 models', 20_000, (i: number) => (i < 19_999 ? [i + 1] : [])],
] as [string, number, (i: number) => number[]][]) {
  test(`${what} is read, and calls are stripped by it`, async () => {
    const { dir, sha } = repoWith({ 'openapi.json': models(count, links) });
    const started = Date.now();
    const result = await readSpecAt(dir, sha, 'openapi.json');
    assert.ok(Date.now() - started < 3000, `${Date.now() - started} ms`);
    assert.ok(result.spec, result.spec === null ? result.reason : '');
    assert.equal(Object.keys(result.spec.components!.schemas).length, count);
    const body = JSON.stringify({ kind: 'model', next0: { kind: 'model', next0: { kind: 'model' } } });
    const interaction = { endpoint: '/a', origin: 'http://localhost:1', httpMethod: 'GET', responseCode: 200, responsePayload: { kind: 'JSON', jsonBody: body } };
    const [call] = stripCalls([{ interactions: [interaction] }], result.spec, ['http://localhost:1']);
    assert.deepEqual(call!.responseFields, ['/kind', '/next0', '/next0/kind', '/next0/next0', '/next0/next0/kind']);
  });
}

const schemaOf = (spec: any) => spec.paths['/a'].get.responses['200'].content['application/json'].schema;
const answering = (content: object) => ({ openapi: '3.0.0', paths: { '/a': { get: { responses: { '200': { content } } } } } });

test('only the formats of OpenAPI and JSON Schema are kept', async () => {
  const known = ['date', 'date-time', 'time', 'duration', 'email', 'uri', 'uuid', 'int32', 'int64', 'float', 'double', 'byte', 'binary', 'password', 'hostname', 'ipv4', 'ipv6'];
  const other = ['janedoe', 'john-smith', 'Date', 'x-acme', 'toString', '__proto__'];
  const properties = Object.fromEntries([...known, ...other].map((format, i) => [`p${i}`, { type: 'string', format }]));
  const spec = await specOf(answering({ 'application/json': { schema: { properties } } }));
  assert.deepEqual(Object.values<any>(schemaOf(spec).properties).map((p) => p.format).filter(Boolean), known);
});

test('a media type is kept only as far as its kind is a known one', async () => {
  const types = {
    'application/vnd.john.smith+json': { schema: { properties: { a: {} } } },
    'application/vnd.acme+xml; charset=utf-8': {},
    'Application/JSON; charset=utf-8': { schema: { properties: { b: {} } } },
    'application/x-www-form-urlencoded': {},
    'multipart/form-data; boundary=jane': {},
    'text/plain': {},
    'text/xml': {},
    'application/octet-stream': {},
    'image/jane-doe': {},
    'jane/doe': {},
  };
  const content = (await specOf(answering(types))).paths['/a'].get.responses['200'].content;
  assert.deepEqual(Object.keys(content).sort(), [
    'application/json', 'application/octet-stream', 'application/other', 'application/x-www-form-urlencoded',
    'application/xml', 'multipart/form-data', 'text/plain', 'text/xml',
  ]);
  // Those that come to the same keep the schemas of both.
  assert.deepEqual(content['application/json'].schema, { oneOf: [{ properties: { a: {} } }, { properties: { b: {} } }] });
});

test('a schema named by its file alone is numbered, the same way each time', async () => {
  const ref = (to: string) => ({ $ref: to });
  const files = {
    'openapi.json': answering({ 'application/json': { schema: { properties: { a: ref('./jane-doe.yaml'), b: ref('./john.smith.yaml'), c: ref('./jane-doe.yaml'), d: ref('#/components/schemas/Schema_2') } } } }) as any,
    'jane-doe.yaml': 'type: object',
    'john.smith.yaml': 'type: string',
  };
  files['openapi.json'].components = { schemas: { Schema_2: { type: 'integer' } } };
  const { dir, sha } = repoWith(files);
  const spec: any = JSON.parse(JSON.stringify(await loadSpecAt(dir, sha, 'openapi.json')));
  assert.deepEqual(Object.values<any>(schemaOf(spec).properties).map((p) => p.$ref.split('/').pop()), ['Schema_1', 'Schema_2', 'Schema_1', 'Schema_2_2']);
  assert.deepEqual(spec.components.schemas, { Schema_1: { type: 'object' }, Schema_2: { type: 'string' }, Schema_2_2: { type: 'integer' } });
});

test('a server path is templated as a call with no spec is', async () => {
  assert.deepEqual(await served(['https://h/orgs/support/api/price']), ['/orgs/{id}/api/{id}/hosts']);
});

test('reading a spec never throws: whatever goes wrong, there is no spec and a reason', async () => {
  const { dir } = repoWith({
    'chain.json': { openapi: '3.0.0', paths: { '/a': { $ref: '#/x/0' } }, x: Array.from({ length: 20_000 }, (_, i) => ({ $ref: `#/x/${i + 1}` })) },
    'version.json': { openapi: { toString: 1 }, paths: {} },
    'deep.json': `{"openapi":"3.0.0","paths":{},"x":${'['.repeat(200_000)}${']'.repeat(200_000)}}`,
  });
  const cases: [any, any, any][] = [
    [dir, 'HEAD', 'chain.json'],
    [dir, 'HEAD', 'version.json'],
    [dir, 'HEAD', 'deep.json'],
    [dir, 'HEAD', undefined],
    [dir, undefined, 'chain.json'],
    [path.join(dir, 'nowhere'), 'HEAD', 'chain.json'],
    [undefined, 'HEAD', 'chain.json'],
  ];
  for (const [repo, sha, file] of cases) {
    const result = await readSpecAt(repo, sha, file);
    // The chain of paths ends in nothing, which leaves a spec without that path.
    if (result.spec) assert.deepEqual(Object.keys(result.spec.paths), [], file);
    else assert.ok(result.reason, String(file));
    await loadSpecAt(repo, sha, file);
  }
});

test('nothing sensitive that is written in the spec itself gets out, in the document or with a call', async () => {
  const PLANTED = {
    email: 'jane.doe@corp.example', ip: '10.20.30.40', ip6: '2001:db8::8a2e:370:7334', phone: '555-1234', token: 'glpat-aB3dE5fG7hJ9kL1m',
    hex: '9f86d081884c7d659a2feaa0c55ad015', tenant: 'priyanka-raman', host: 'secret-host', company: 'acmewidgets',
  };
  const { email, ip, ip6, phone, token, hex, tenant, host, company } = PLANTED;
  const values = [email, ip, ip6, phone, token, hex];
  const schema = {
    type: 'object',
    properties: {
      ...Object.fromEntries(values.map((v) => [v, { type: 'string' }])),
      plain: { type: 'string', format: tenant, enum: [...values, 'up'] },
      other: { $ref: `./${tenant}.json` },
      again: { $ref: `./${company}.json#/` },
    },
    required: values,
  };
  const content = { [`application/vnd.${company}+json`]: { schema }, [`${tenant}/${company}`]: {} };
  const parameters = [...values, tenant].map((name) => ({ name, in: 'path', schema: { type: 'string', format: company } }));
  const operation = { parameters, requestBody: { content }, responses: { '200': { content } } };
  const { dir, sha } = repoWith({
    'openapi.json': {
      openapi: '3.0.0',
      servers: [{ url: `https://${company}:${token}@${host}.example/t/${tenant}/${ip}/${email}` }],
      paths: {
        [`/a/{${tenant}}/{${email}}`]: { post: operation },
        [`/b/${email}/${ip}/${ip6}/${phone}/${token}/${hex}`]: { post: operation },
      },
    },
    [`${tenant}.json`]: { type: 'string' },
    [`${company}.json`]: { type: 'integer' },
  });
  const spec = await loadSpecAt(dir, sha, 'openapi.json');
  assert.ok(spec);
  const body = JSON.stringify(Object.fromEntries([...values.map((v) => [v, v]), ...values.map((v) => ['plain', v]), ['other', tenant]]));
  const calls = Object.keys(spec.paths).map((key) => ({
    endpoint: key.replace(/\{[^}]*\}/g, tenant),
    origin: 'http://localhost:1',
    httpMethod: 'POST',
    responseCode: 200,
    requestPayload: { kind: 'JSON', jsonBody: body },
    responsePayload: { kind: 'JSON', jsonBody: body },
  }));
  const stripped = stripCalls([{ interactions: calls }], spec, ['http://localhost:1']);
  assert.equal(stripped.length, 2);
  assert.ok(stripped.every((c) => c.responseFields.includes('/plain')));
  const out = JSON.stringify([spec, stripped]).toLowerCase();
  for (const [what, planted] of Object.entries(PLANTED)) assert.ok(!out.includes(planted.toLowerCase()), `${what} in ${out}`);
});

test('path parameters that are no identifiers are numbered by position, in the spec and in matched calls', async () => {
  const parameter = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string' } });
  const spec = await specOf({
    openapi: '3.0.0',
    paths: { '/o/{org-id}/r/{repo-id}': { parameters: [parameter('org-id')], get: { parameters: [parameter('repo-id'), parameter('not-in-path')] } } },
  });
  assert.deepEqual(Object.keys(spec.paths), ['/o/{param1}/r/{param2}']);
  assert.deepEqual(spec.paths['/o/{param1}/r/{param2}'].get.parameters.map((p: any) => p.name), ['param1', 'param2']);
  const interaction = { endpoint: '/o/acme/r/widgets', origin: 'http://localhost:1', httpMethod: 'GET', responseCode: 200 };
  assert.equal(stripCalls([{ interactions: [interaction] }], spec, ['http://localhost:1'])[0]!.path, '/o/{param1}/r/{param2}');
});
