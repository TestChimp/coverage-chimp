/**
 * What the Python processes of a run's servers vouch for. A process without our hook may have run any component's code
 * unseen, unless it only started others. Bundled into the preload.
 */
import path from 'node:path';

export interface PythonComponent {
  name: string;
  /** Absolute, with links resolved. */
  roots: string[];
}

export interface PythonArguments {
  /** The `.py` file it runs, when its arguments say so for certain. */
  script?: string;
  /** What it runs, as far as it may be shown: the script, `-m module`, `-c` or a console script's name. */
  runs?: string;
  /** An option that keeps our hook from loading. */
  flag?: '-I' | '-E' | '-S';
}

export interface PythonProcess {
  pid: number;
  /** The processes it comes from, in its server's group. */
  ancestors: number[];
}

export interface HookedProcess {
  pid: number;
  /** How it is called in a note. */
  name: string;
  /** The files that name it, the clearest first: the module it serves, then its script. */
  mains: string[];
  cwd?: string;
  /** The files it ran lines of. */
  files: string[];
}

/** Python programs that start other programs, and so run none of the project's code themselves. */
const LAUNCHERS = new Set(['poetry', 'pdm', 'hatch', 'pipenv', 'honcho', 'invoke', 'supervisord', 'nox']);

export function describePython(argv: string[]): PythonArguments | 'tool' {
  let flag: PythonArguments['flag'];
  const found = (runs?: string, script?: string): PythonArguments => ({ script, runs, flag });
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '-m') {
      const module = argv[++i] ?? '';
      if (LAUNCHERS.has(module)) return 'tool';
      if (module !== 'coverage' || argv[i + 1] !== 'run') {
        return found(/^[\w.]+$/.test(module) ? `-m ${module}` : '-m');
      }
      i++;
    } else if (arg === '-c') {
      return found('-c');
    } else if (arg === '-X' || arg === '-W') {
      i++;
    } else if (arg.startsWith('-')) {
      // Short options may be written together, as in `-IB`.
      if (/^-[bBdEhiIOPqsSuvx]+$/.test(arg)) flag ??= (['-I', '-E', '-S'] as const).find((f) => arg.includes(f[1]!));
    } else {
      const name = path.basename(arg);
      if (LAUNCHERS.has(name)) return 'tool';
      // Anything else is a console script, or the value of an option we do not know.
      if (arg.endsWith('.py')) return found(arg, arg);
      return found(/^[\w.-]{1,40}$/.test(name) ? name : undefined);
    }
  }
  return found();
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

export interface Judgement<P> {
  /** Processes without our hook that may have run code of the components. */
  unvouched: P[];
  /** The components whose code a hooked process ran. `own` when one of those processes is that component's server. */
  ran: Map<string, { own: boolean; servers: string[] }>;
}

/**
 * All paths are absolute with links resolved. A process without our hook is harmless only when a hooked one comes from
 * it, and so it started a server and was none itself. Launchers are not among `seen`.
 */
export function judge<P extends PythonProcess>(components: PythonComponent[], hooked: HookedProcess[], seen: P[]): Judgement<P> {
  const of = (file: string | undefined) => (file === undefined ? undefined : componentOf(file, components));
  const pids = new Set(hooked.map((p) => p.pid));
  const starters = new Set(seen.filter((p) => pids.has(p.pid)).flatMap((p) => p.ancestors));
  const unvouched = seen.filter((p) => !pids.has(p.pid) && !starters.has(p.pid));
  const ran: Judgement<P>['ran'] = new Map();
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
  return { unvouched, ran };
}
