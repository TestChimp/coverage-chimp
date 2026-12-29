/** What of a start command and of an address is ever shown. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addressOnly, commandSummary, redact } from '../src/check/redact.ts';

test('of a start command only the program and what it runs are shown', () => {
  const shown: [string, string][] = [
    ['curl -H "X-Api-Key: abc123secret" http://127.0.0.1:1', 'curl'],
    [`curl --data '{"token":"tok-plain-9"}' localhost`, 'curl'],
    ['mysql -pHunter2 -e "select 1"', 'mysql'],
    ['curl https://hooks.slack.com/services/T00/B00/s3cretpath', 'curl'],
    ['notify hooks.slack.com/services/T00/B00/s3cretpath', 'notify'],
    ['env > "$OUT/env" && exec node server/index.cjs', 'node server/index.cjs'],
    ['cd api && API_KEY=abc123def PORT=1 node --inspect=127.0.0.1:9229 s.js --token tok-999888', 'node s.js'],
    ['node --require ./hook.js .next/standalone/server.js | tee log', 'node .next/standalone/server.js'],
    ['npm run build && npm run start -- --password hunter2', 'npm run start'],
    ['uv run uvicorn app.main:app --port 8000', 'uvicorn app.main:app'],
    ['python -m uvicorn app.main:app', 'python -m uvicorn app.main:app'],
    ['"/opt/my tools/python" -u manage.py runserver', 'python manage.py'],
    ['next start -p 3000', 'next start'],
    ['docker compose up api', 'docker compose up'],
    ['make serve SECRET=x', 'make serve'],
    ['sh ./start.sh api', 'sh ./start.sh'],
    [`sh -c 'cd . && TOKEN=abc node s.js'`, 'node s.js'],
    ['node -e "const key = 1"', 'node'],
  ];
  for (const [command, expected] of shown) assert.equal(commandSummary(command), expected, command);
});

test('of an address only the scheme, host and port are shown, also inside a message', () => {
  assert.equal(addressOnly('https://bob:hunter2@example.com:8443/services/s3cret?k=v#f'), 'https://example.com:8443');
  assert.equal(addressOnly('127.0.0.1:9229/s3cret'), '127.0.0.1:9229');
  assert.equal(redact('Failed to reach https://hooks.slack.com/services/T0/s3cret, sorry'), 'Failed to reach https://hooks.slack.com, sorry');
  assert.doesNotMatch(redact(`postgres://u:pa'ss@host/db`), /pa/);
  assert.equal(redact('http://127.0.0.1:${port}/x'), 'http://127.0.0.1:${port}');
});

test('a secret in a message is masked and its field keeps its name', () => {
  assert.equal(redact('X-Api-Key: abc123secret'), 'X-Api-Key: <redacted>');
  assert.equal(redact('{"token":"tok-plain-9","a":1}'), '{"token":<redacted>,"a":1}');
  assert.equal(redact('DB_PASSWORD=hunter2 failed'), 'DB_PASSWORD=<redacted> failed');
});
