/**
 * Which app port goes with which `node-inspector` endpoint, so that nobody has to type `--inspect`. A wrong pair cannot
 * give a wrong number (the run checks who answered), but it gives none, so a pair is only made when it is clear.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CodeCoverageConfig } from '@testchimp/code-coverage';
import { parseEndpoint } from '../run/collectors.js';
import { redact } from './redact.js';

export interface Server {
  command: string;
  port?: number;
  /** Absolute. */
  cwd: string;
}

export interface InspectPlan {
  inspect: { appPort: number; inspectorPort: number; component: string }[];
  unresolved: { component: string; endpoint: string; inspectorPort?: number; reason: string }[];
}

const NOT_NODE =
  /(^|[\s;&|/"'])(python[\d.]*|uvicorn|gunicorn|hypercorn|flask|django-admin|poetry|pipenv|uv|mvnw?|gradlew?|java|dotnet|go|cargo|rails|bundle|php|docker|docker-compose)(?=$|[\s"';&|])|\.(py|jar|rb)\b/;
/** Servers of browser files only. Their process runs none of a backend's code. */
const FRONTEND_ONLY = /(^|[\s;&|/])(vite(?!-node)|ng serve|react-scripts|webpack-dev-server|webpack serve|http-server|serve|storybook)(?=$|[\s;&|])/;
const GENERIC = new Set(['app', 'server', 'web', 'src', 'dev', 'start', 'run', 'node']);

/** The command, followed by the package.json script it runs, if it runs one. */
export function expanded({ command, cwd }: Pick<Server, 'command' | 'cwd'>): string {
  const texts = [command];
  const changed = /(?:^|&&|;)\s*cd\s+([^\s;&|]+)/.exec(command)?.[1];
  const dir = changed ? path.resolve(cwd, changed) : cwd;
  for (const [, script] of command.matchAll(/\b(?:npm|pnpm|yarn|bun)(?:\s+run)?\s+([\w:.-]+)/g)) {
    try {
      const { scripts } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (typeof scripts?.[script!] === 'string') texts.push(scripts[script!]);
    } catch {
      // No package.json to read.
    }
  }
  return texts.join(' ; ');
}

/** How clearly a server is the one that runs a component. */
function score(
  server: Server,
  text: string,
  component: CodeCoverageConfig['components'][number],
  root: string,
  basePorts: number[],
): number {
  const cwd = path.relative(root, server.cwd).split(path.sep).join('/');
  const roots = component.sourceRoots.map((r) => path.posix.normalize(r).replace(/\/$/, ''));
  const words = ` ${text} `;
  const mentions = (name: string) => new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(words);
  let points = 0;
  if (cwd && !cwd.startsWith('..') && roots.some((r) => r === cwd || r.startsWith(`${cwd}/`) || cwd.startsWith(`${r}/`))) points += 2;
  if (roots.some((r) => r !== '.' && !GENERIC.has(r.split('/')[0]!) && mentions(r.split('/')[0]!))) points += 2;
  else if (roots.some((r) => r !== '.' && mentions(`cd ${r.split('/')[0]}`))) points += 2;
  if (component.framework === 'next' && /(^|[\s/.])next(?=$|[\s/])/.test(words)) points += 2;
  // A component whose code also runs in the browser is served where the browser goes.
  if (component.collectors.some((c) => c.type === 'browser') && basePorts.includes(server.port!)) points += 2;
  if (component.name.length > 2 && !GENERIC.has(component.name) && mentions(component.name)) points += 1;
  return points;
}

export function planInspectors(
  config: CodeCoverageConfig | undefined,
  root: string,
  servers: Server[],
  /** Ports the tests' local base URLs name: where the browser goes. */
  basePorts: number[],
  /** For an app the user started: inspector ports, and the app port shown to be served by the same process. */
  running: Map<number, number> = new Map(),
): InspectPlan {
  const plan: InspectPlan = { inspect: [], unresolved: [] };
  const wanted = (config?.components ?? []).flatMap((component) =>
    component.collectors.flatMap((c) =>
      c.type === 'node-inspector' ? c.endpoints.map((endpoint) => ({ component, endpoint })) : [],
    ),
  );
  // Components may share a server, and so an endpoint.
  const endpoints = [...new Map(wanted.map((w) => [parseEndpoint(w.endpoint)?.port ?? w.endpoint, w])).values()];
  const usable = servers
    .map((server) => ({ server, text: expanded(server) }))
    .filter(({ server, text }) => server.port !== undefined && !NOT_NODE.test(text) && !FRONTEND_ONLY.test(text));

  const best = endpoints.map(({ component }) => {
    if (endpoints.length === 1 && usable.length === 1) return usable[0];
    const scored = usable.map((u) => ({ u, points: score(u.server, u.text, component, root, basePorts) }));
    const top = Math.max(0, ...scored.map((s) => s.points));
    const winners = scored.filter((s) => top > 0 && s.points === top);
    return winners.length === 1 ? winners[0]!.u : undefined;
  });

  endpoints.forEach(({ component, endpoint }, i) => {
    const inspectorPort = parseEndpoint(endpoint)?.port;
    const name = redact(component.name);
    const found = best[i];
    const clear = found && best.filter((b) => b === found).length === 1;
    const appPort = (inspectorPort === undefined ? undefined : running.get(inspectorPort)) ?? (clear ? found.server.port : undefined);
    if (appPort !== undefined && inspectorPort !== undefined) {
      plan.inspect.push({ appPort, inspectorPort, component: name });
      return;
    }
    const listening = servers.flatMap((s) => (s.port === undefined ? [] : [s.port]));
    const pass = `pass --inspect <app port>:${inspectorPort} to run`;
    const reason =
      inspectorPort === undefined
        ? `Coverage Chimp can only measure an inspector on this machine, not ${redact(endpoint)}.`
        : usable.length
          ? `It is not clear which server runs ${name} (inspector ${redact(endpoint)}). The webServer entries listen on ` +
            `${listening.join(', ')}; ${pass}.`
          : servers.length
            ? `No webServer entry in the Playwright config starts a Node server for ${name} (inspector ${redact(endpoint)}). ` +
              `Start it yourself with node --inspect=127.0.0.1:${inspectorPort} and ${pass}.`
            : `The config has no webServer, so the port of ${name} is not known. Start it with ` +
              `--inspect=127.0.0.1:${inspectorPort} and ${pass}.`;
    plan.unresolved.push({ component: name, endpoint: redact(endpoint), inspectorPort, reason });
  });
  return plan;
}
