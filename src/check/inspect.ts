/**
 * Which app port goes with which `node-inspector` endpoint, so that nobody has to type `--inspect`. A wrong pair would
 * report another server's coverage as the component's: the run only checks that the server it paired is the one that
 * answered. So a pair needs something that points at the component, and the run then counts it only if the script or
 * folder of the server that opened the inspector is inside the component, or is its Next.js server.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CodeCoverageConfig } from '@testchimp/code-coverage';
import { parseEndpoint, samePackage } from '../run/collectors.js';
import { addressOnly, redact } from './redact.js';

export interface Server {
  command: string;
  port?: number;
  /** Absolute. */
  cwd: string;
}

export interface InspectPlan {
  /** `running` when the app was already up, and one process was shown to have both ports. */
  inspect: { appPort: number; inspectorPort: number; component: string; running?: true }[];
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

const inside = (file: string, root: string) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The paths a command names that exist, resolved from the folder it runs them in. */
function namedPaths(server: Server, text: string): string[] {
  const changed = /(?:^|&&|;)\s*cd\s+([^\s;&|"']+)/.exec(server.command)?.[1];
  const dirs = [server.cwd, ...(changed ? [path.resolve(server.cwd, changed)] : [])];
  return text
    .split(/[\s;&|"'=]+/)
    .filter((word) => /[./]/.test(word) && !word.startsWith('-') && !/^\.{1,2}\/?$/.test(word))
    .flatMap((word) => dirs.map((dir) => path.resolve(dir, word)))
    .filter((file) => fs.existsSync(file));
}

/** How clearly a server is the one that runs a component. Nothing points at the component when it is 0. */
function score(
  server: Server,
  text: string,
  component: CodeCoverageConfig['components'][number],
  root: string,
  basePorts: number[],
): number {
  const roots = component.sourceRoots.map((r) => path.resolve(root, r));
  const words = ` ${text} `;
  const mentions = (name: string) => new RegExp(`(^|[^\\w.-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(words);
  const relative = roots.map((r) => path.relative(root, r).split(path.sep).join('/')).filter(Boolean);
  let points = 0;
  if (roots.some((r) => inside(server.cwd, r))) points += 2;
  const named = namedPaths(server, text);
  const inRoots = named.some((file) => roots.some((r) => inside(file, r)));
  // What a build step wrote, in the package the sources are in.
  const built = named.some(
    (file) => /[\\/](dist|build|out|lib)[\\/]/.test(`${path.sep}${path.relative(root, file)}`) && roots.some((r) => samePackage(file, r, root)),
  );
  // A folder is mentioned whole: `packages/web` says nothing of `packages/api`.
  if (inRoots || built || relative.some((r) => (!GENERIC.has(r) && mentions(r)) || mentions(`cd ${r}`))) points += 2;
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
    const up = inspectorPort === undefined ? undefined : running.get(inspectorPort);
    const appPort = up ?? (clear ? found.server.port : undefined);
    if (appPort !== undefined && inspectorPort !== undefined) {
      plan.inspect.push({ appPort, inspectorPort, component: name, ...(up !== undefined && { running: true as const }) });
      return;
    }
    const listening = servers.flatMap((s) => (s.port === undefined ? [] : [s.port]));
    const pass = `pass --inspect <app port>:${inspectorPort} to run`;
    const reason =
      inspectorPort === undefined
        ? `Coverage Chimp can only measure an inspector on this machine, not ${addressOnly(endpoint)}.`
        : usable.length
          ? `It is not clear which server runs ${name} (inspector ${addressOnly(endpoint)}). The webServer entries listen on ` +
            `${listening.join(', ')}; ${pass}.`
          : servers.length
            ? `No webServer entry in the Playwright config starts a Node server for ${name} (inspector ${addressOnly(endpoint)}). ` +
              `Start it yourself with node --inspect=127.0.0.1:${inspectorPort} and ${pass}.`
            : `The config has no webServer, so the port of ${name} is not known. Start it with ` +
              `--inspect=127.0.0.1:${inspectorPort} and ${pass}.`;
    plan.unresolved.push({ component: name, endpoint: addressOnly(endpoint), inspectorPort, reason });
  });
  return plan;
}
