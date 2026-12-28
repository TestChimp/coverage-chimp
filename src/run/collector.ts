/** Stands in for the TestChimp backend on 127.0.0.1 and writes every request to a JSONL file. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';

export interface Collector {
  url: string;
  close(): Promise<void>;
}

/** Screenshots, videos and traces. They are never kept. */
const UPLOAD = '/upload_attachment';

function parseBody(raw: Buffer, encoding: string | undefined): unknown {
  let text: string;
  try {
    text = (encoding === 'gzip' ? zlib.gunzipSync(raw) : raw).toString('utf8');
  } catch {
    return { unreadableBytes: raw.length };
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function startCollector(logFile: string): Promise<Collector> {
  fs.writeFileSync(logFile, '', { mode: 0o600 });
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    const upload = url.split('?')[0]!.endsWith(UPLOAD);
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (!upload) chunks.push(chunk);
    });
    req.on('end', () => {
      const body = upload ? { droppedBytes: size } : parseBody(Buffer.concat(chunks), req.headers['content-encoding']);
      fs.appendFileSync(logFile, `${JSON.stringify({ method: req.method, url, body })}\n`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(upload ? '{"gcpPath":"local/dropped"}' : '{}');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
