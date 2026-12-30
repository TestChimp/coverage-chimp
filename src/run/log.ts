/** Reads the collector's log. */
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

/** The bodies sent to one route, one at a time: the log can be larger than a string may be. */
export function* logBodies<T extends object>(logFile: string, route: string): Generator<T> {
  const file = fs.openSync(logFile, 'r');
  try {
    const chunk = Buffer.alloc(1 << 16);
    const decoder = new StringDecoder('utf8');
    let line: string[] = [];
    for (let read; (read = fs.readSync(file, chunk)) > 0; ) {
      const [first = '', ...rest] = decoder.write(chunk.subarray(0, read)).split('\n');
      line.push(first);
      for (const next of rest) {
        const body = bodyOf<T>(line.join(''), route);
        if (body) yield body;
        line = [next];
      }
    }
  } finally {
    fs.closeSync(file);
  }
}

function bodyOf<T>(line: string, route: string): T | undefined {
  if (!line.includes(route)) return undefined;
  try {
    const { url, body } = JSON.parse(line);
    return url.split('?')[0].endsWith(route) && body && typeof body === 'object' ? body : undefined;
  } catch {
    return undefined;
  }
}
