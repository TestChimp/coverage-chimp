/** Stands in for the TestChimp backend on 127.0.0.1 and writes every request to a JSONL file. */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { INSPECTOR_ROUTE, SERVER_ROUTE } from './env.js';

export interface CollectorStatus {
  componentName: string;
  collectorType: string;
  status: string;
}

interface Evidence {
  componentName: string;
  side: string;
  coveredRelLines: number[];
}

/** What the preload said when a server listened on an app port. */
export interface InspectorReport {
  appPort: number;
  inspectorPort: number;
  opened: boolean;
  /** Of the inspector that was opened. No other process has the same. */
  id?: string;
  /** What the process runs, and the folder it is in. */
  script?: string;
  cwd?: string;
}

export interface Collector {
  url: string;
  /** Whether Playwright reported the end of its run. */
  completed(): boolean;
  /** The last status given for each coverage collector when a batch was closed. */
  closed(): CollectorStatus[];
  inspectors(): InspectorReport[];
  /** Components whose server evidence has at least one covered line. */
  serverCodeRan(): Set<string>;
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
  const closed = new Map<string, CollectorStatus>();
  const inspectors: InspectorReport[] = [];
  const serverCodeRan = new Set<string>();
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
      if (url === INSPECTOR_ROUTE) {
        inspectors.push(body as InspectorReport);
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
      if (route.endsWith('/coverage/batch_close')) {
        // A component may have two collectors of one type, which are told apart by nothing: the worst one counts.
        const now = new Map<string, CollectorStatus>();
        for (const c of (body as { collectors?: CollectorStatus[] }).collectors ?? []) {
          const key = `${c.componentName}\n${c.collectorType}`;
          if ((now.get(key)?.status ?? 'CODE_COLLECTOR_OK') === 'CODE_COLLECTOR_OK') now.set(key, c);
        }
        for (const [key, c] of now) closed.set(key, c);
      }
      if (route.endsWith('/ingest_code_function_evidence')) {
        for (const e of (body as { evidence?: Evidence[] }).evidence ?? []) {
          if (e.side === 'CODE_SIDE_SERVER' && e.coveredRelLines.length) serverCodeRan.add(e.componentName);
        }
      }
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
    closed: () => [...closed.values()],
    inspectors: () => inspectors,
    serverCodeRan: () => serverCodeRan,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
