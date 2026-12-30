/** Whether the Playwright arguments of a run select a part of the suite. */

/** Options that take the next word as their value, which is then no file filter. */
const WITH_VALUE = new Set(
  `-c --config -j --workers --retries --repeat-each --max-failures --reporter --output --timeout --global-timeout --trace
  --tsconfig --browser --update-source-method`.split(/\s+/),
);
const SELECTS = /^(-g.*|--grep(-invert)?|-G.*|--project|--shard|--last-failed|--only-changed|--test-list(-invert)?)(=.*)?$/;
/** What the list of the whole suite needs too. */
const CONFIG = /^(-c|--config|--tsconfig)(=.*)?$/;

export function selection(args: string[]): { subset: boolean; configArgs: string[] } {
  let subset = false;
  const configArgs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (SELECTS.test(arg)) {
      subset = true;
      // Their values, which may be more than one for --project, are read as further filters below.
      continue;
    }
    // A word that is no option and no option's value is a file or folder filter.
    if (!arg.startsWith('-') && arg !== '') subset = true;
    const takes = WITH_VALUE.has(arg) && i + 1 < args.length;
    if (CONFIG.test(arg)) configArgs.push(...args.slice(i, i + (takes ? 2 : 1)));
    else if (/^-c./.test(arg)) configArgs.push(arg);
    if (takes) i++;
  }
  return { subset, configArgs };
}
