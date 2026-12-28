/** Stands in for the TestChimp backend on 127.0.0.1 and writes every request to a JSONL file. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { SERVER_ROUTE } from './env.js';

export interface CollectorStatus {
  componentName: string;
  collectorType: string;
  status: string;
}

export interface Collector {
  url: string;
  /** Whether Playwright reported the end of its run. */
  completed(): boolean;
  /** What the reporter said about each coverage collector when it closed the batch. */
  closed(): CollectorStatus[];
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

export interface CollectorEvents {
  /** The log cannot be written, so the run should be stopped. */
  onFailure(error: Error): void;
  /** Playwright started a `webServer`. */
  onServer(pid: number): void;
}

export async function startCollector(logFile: string, events: CollectorEvents): Promise<Collector> {
  fs.writeFileSync(logFile, '', { mode: 0o600 });
  fs.chmodSync(logFile, 0o600);
  let completed = false;
  let closed: CollectorStatus[] = [];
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
      if (url === SERVER_ROUTE) {
        // Ours, not part of the run's results, and needed even when the log cannot be written.
        events.onServer((body as { pid: number }).pid);
        res.end();
        return;
      }
      try {
        fs.appendFileSync(logFile, `${JSON.stringify({ method: req.method, url, body })}\n`, { mode: 0o600 });
      } catch (error) {
        res.writeHead(500).end();
        events.onFailure(new Error(`Could not write the run log: ${(error as Error).message}. The run was stopped.`));
        return;
      }
      const route = url.split('?')[0]!;
      if (route.endsWith('/complete_batch_invocation')) completed = true;
      if (route.endsWith('/coverage/batch_close')) closed = (body as { collectors?: CollectorStatus[] }).collectors ?? [];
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
    completed: () => completed,
    closed: () => closed,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
