/** A failure with a message for the user. 1: could not measure. 2: wrong usage. 130: interrupted. */
export class CliError extends Error {
  readonly exitCode: 1 | 2 | 130;

  constructor(message: string, exitCode: 1 | 2 | 130) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Says which command it was, so that nothing else is taken for the cause. */
export class GitFailed extends CliError {
  constructor(args: string[]) {
    super(`There is no report: the command \`git ${args.join(' ')}\` failed. Run it in your repo to see why.`, 1);
  }
}
