/**
 * What the Python processes of a run's servers vouch for. A process without our hook may have run any component's code
 * unseen, unless it is clearly something beside the project. Bundled into the preload.
 */
import path from 'node:path';

export interface PythonComponent {
  name: string;
  /** Absolute, with links resolved. */
  roots: string[];
}

export interface PythonProcess {
  /** The `.py` file it runs, when its arguments say so for certain. */
  script?: string;
  /** The folder it started in, when the machine tells. */
  cwd?: string;
}

export interface HookedProcess {
  /** How it is called in a note. */
  name: string;
  /** The files that name it, the clearest first: the module it serves, then its script. */
  mains: string[];
  cwd?: string;
  /** The files it ran lines of. */
  files: string[];
}

/** Python programs that serve files or start other programs, and so run none of the project's code themselves. */
const LAUNCHERS = new Set(['poetry', 'pdm', 'hatch', 'pipenv', 'honcho', 'invoke', 'supervisord', 'nox']);

export function describePython(argv: string[]): PythonProcess | 'tool' {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-m') {
      const module = argv[++i] ?? '';
      if (module === 'http.server' || LAUNCHERS.has(module)) return 'tool';
      if (module !== 'coverage' || argv[++i] !== 'run') return {};
    } else if (arg === '-c') {
      return {};
    } else if (arg === '-X' || arg === '-W') {
      i++;
    } else if (!arg.startsWith('-')) {
      if (LAUNCHERS.has(path.basename(arg))) return 'tool';
      // Anything else is a console script, or the value of an option we do not know.
      return arg.endsWith('.py') ? { script: arg } : {};
    }
  }
  return {};
}

/** The component whose source root holds a file, the innermost one when roots are nested. */
function componentOf(file: string, components: PythonComponent[]): string | undefined {
  let found: { name: string; length: number } | undefined;
  for (const { name, roots } of components) {
    for (const root of roots) {
      const inside = file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
      if (inside && root.length > (found?.length ?? 0)) found = { name, length: root.length };
    }
  }
  return found?.name;
}

export interface Judgement {
  /** A process without our hook may have run code of the components. */
  blocked: boolean;
  /** The scripts of processes without our hook that have nothing to do with the components. */
  outside: string[];
  /** The components whose code a hooked process ran. `own` when one of those processes is that component's server. */
  ran: Map<string, { own: boolean; servers: string[] }>;
}

/** All paths are absolute with links resolved, but for a script that could not be resolved. */
export function judge(components: PythonComponent[], hooked: HookedProcess[], unhooked: PythonProcess[]): Judgement {
  const of = (file: string | undefined) => (file === undefined ? undefined : componentOf(file, components));
  const blocked = unhooked.some(({ script, cwd }) => !script || !path.isAbsolute(script) || of(script) || of(cwd));
  const ran: Judgement['ran'] = new Map();
  for (const { name, mains, cwd, files } of hooked) {
    const run = new Set(files.flatMap((file) => of(file) ?? []));
    const home = mains.map(of).find(Boolean) ?? of(cwd) ?? (run.size === 1 ? [...run][0] : undefined);
    for (const component of run) {
      const found = ran.get(component) ?? { own: false, servers: [] };
      ran.set(component, found);
      found.own ||= home === component;
      if (!found.servers.includes(name)) found.servers.push(name);
    }
  }
  return { blocked, outside: blocked ? [] : unhooked.map((p) => p.script!), ran };
}
