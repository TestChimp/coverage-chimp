/** `.testchimp/coverage.json`: whether it is there, valid, and keeps every tool on this machine. */
import fs from 'node:fs';
import path from 'node:path';
import type { CodeCoverageConfig } from '@testchimp/code-coverage';
import { addressOnly, redact } from './redact.js';
import { isLocalAddress } from './urls.js';

export const CONFIG_FILE = '.testchimp/coverage.json';

export interface ConfigCheck {
  path: string;
  found: boolean;
  valid: boolean;
  error?: string;
  components: { name: string; language?: string; sourceRoots: string[]; collectors: string[] }[];
  /** The parsed config, when it can be used. Not part of the output. */
  config?: CodeCoverageConfig;
}

export async function checkCoverageConfig(root: string): Promise<ConfigCheck> {
  const file = path.join(root, CONFIG_FILE);
  const base = { path: file, found: fs.existsSync(file), valid: false, components: [] };
  if (!base.found) return base;
  const { parseCodeCoverageConfig } = await import('@testchimp/code-coverage');
  let json: unknown;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { ...base, error: redact(`${CONFIG_FILE} is not valid JSON: ${(error as Error).message}`) };
  }
  let config: CodeCoverageConfig;
  try {
    config = parseCodeCoverageConfig(json);
  } catch (error) {
    return { ...base, error: redact(withValues((error as Error).message, json), 2000) };
  }
  const components = config.components.map((c) => ({
    name: redact(c.name),
    language: c.language,
    sourceRoots: c.sourceRoots.map((r) => redact(r)),
    collectors: c.collectors.map((k) => k.type),
  }));
  const remote = remoteValues(config);
  if (remote.length) {
    const error =
      `${CONFIG_FILE} points outside this machine, which Coverage Chimp never connects to: ${remote.join('; ')}. ` +
      'Use 127.0.0.1 or localhost.';
    return { ...base, components, error };
  }
  return { ...base, valid: true, components, config };
}

/** The validator says where a value is wrong. Add what the value is. */
function withValues(message: string, json: unknown): string {
  return message.replace(/^ {2}- ([\w.]+): .*$/gm, (line, where: string) => {
    const value = where.split('.').reduce<any>((at, key) => at?.[key], json);
    const plain = ['string', 'number', 'boolean'].includes(typeof value);
    return plain ? `${line} (it is ${JSON.stringify(value)})` : line;
  });
}

/** Addresses the TestChimp packages would connect to. */
function remoteValues(config: CodeCoverageConfig): string[] {
  return config.components.flatMap((component) =>
    component.collectors.flatMap((collector) => {
      const c = collector as { buildSha?: { url?: string }; endpoint?: string; endpoints?: string[] };
      const found: [string, string | undefined][] = [
        ['buildSha url', c.buildSha?.url],
        ['endpoint', c.endpoint],
        ...(c.endpoints ?? []).map((e) => ['endpoint', e] as [string, string]),
      ];
      return found
        .filter(([, address]) => address !== undefined && !isLocalAddress(address))
        .map(([what, address]) => redact(`${component.name} has the ${what} "`) + `${addressOnly(address!)}"`);
    }),
  );
}
