/** Who answers on an inspector endpoint. A Node process gives its inspector an id that no other process can have. */
import http from 'node:http';
import { parseEndpoint } from './collectors.js';

/** Stands for something that answers on the port and is not a Node inspector. */
export const NOT_AN_INSPECTOR = '?';

/** The ids of everything answering on the endpoint. Empty if nothing is. */
export async function inspectorIds(endpoint: string): Promise<string[]> {
  const parsed = parseEndpoint(endpoint);
  if (!parsed) return [];
  const found = await Promise.all(parsed.hosts.map((host) => ask(host, parsed.port)));
  return [...new Set(found.flat())].sort();
}

function ask(host: string, port: number): Promise<string[]> {
  return new Promise((resolve) => {
    const request = http.get({ host, port, path: '/json/list', agent: false, timeout: 1000 }, (response) => {
      let body = '';
      response.on('data', (chunk) => (body += chunk));
      response.on('error', () => resolve([NOT_AN_INSPECTOR]));
      response.on('end', () => {
        try {
          resolve((JSON.parse(body) as { id: unknown }[]).map((target) => String(target.id)));
        } catch {
          resolve([NOT_AN_INSPECTOR]);
        }
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', () => resolve([]));
  });
}
