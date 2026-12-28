const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

// Lets a test see what reached this process.
if (process.env.TOY_OUT) {
  const settings = Object.entries(process.env).filter(([name]) => /^(TESTCHIMP_|EXPLORECHIMP_)/.test(name));
  fs.writeFileSync(
    path.join(process.env.TOY_OUT, 'server.json'),
    JSON.stringify({ pid: process.pid, settings: Object.fromEntries(settings) }),
  );
}

function hello() {
  return { hello: 'world' };
}

function never() {
  return 'never';
}

// The browser file with an inline source map, so browser coverage maps back to web/app.js.
function bundle() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');
  const map = {
    version: 3,
    sources: ['web/app.js'],
    sourcesContent: [src],
    names: [],
    mappings: src.split('\n').map((_, i) => (i ? 'AACA' : 'AAAA')).join(';'),
  };
  const encoded = Buffer.from(JSON.stringify(map)).toString('base64');
  // Built in two parts: @testchimp/code-coverage 0.5.1 takes the whole line in one string for this file's own map.
  const marker = 'sourceMapping' + 'URL=';
  return `${src}\n//# ${marker}data:application/json;base64,${encoded}`;
}

const server = http.createServer((req, res) => {
  if (req.url === '/api/hello') {
    res.setHeader('content-type', 'application/json');
    return res.end(JSON.stringify(hello()));
  }
  if (req.url === '/api/never') return res.end(never());
  if (req.url === '/app.js') {
    res.setHeader('content-type', 'text/javascript');
    return res.end(bundle());
  }
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><button id="b">go</button><p id="o"></p><script src="/app.js"></script>');
});

server.listen(Number(process.env.APP_PORT), '127.0.0.1', () => console.log('listening'));
