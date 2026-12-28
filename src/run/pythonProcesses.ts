/**
 * Which Python component a server process belongs to. Coverage of one server must never stand in for another's, so
 * anything that cannot be said with certainty counts against being measured. Bundled into the preload.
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
}

/** Python programs that serve files or start other programs, and so run none of the project's code themselves. */
const LAUNCHERS = new Set(['poetry', 'pdm', 'hatch', 'pipenv']);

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

/** The components a process without our hook may belong to. */
export function suspectComponents(unhooked: PythonProcess[], components: PythonComponent[]): Set<string> {
  return new Set(
    unhooked.flatMap(({ script }) => {
      const own = script === undefined ? undefined : componentOf(script, components);
      return own ? [own] : components.map((c) => c.name);
    }),
  );
}

/** The components that some hooked process ran code of, and of no other one. `ran` has the files of each process. */
export function provenComponents(ran: string[][], components: PythonComponent[]): Set<string> {
  return new Set(
    ran.flatMap((files) => {
      const names = new Set(files.flatMap((file) => componentOf(file, components) ?? []));
      return names.size === 1 ? [...names] : [];
    }),
  );
}
