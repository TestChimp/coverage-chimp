/** A failure with a message for the user. 1: could not measure. 2: wrong usage. 130: interrupted. */
export class CliError extends Error {
  readonly exitCode: 1 | 2 | 130;

  constructor(message: string, exitCode: 1 | 2 | 130) {
    super(message);
    this.exitCode = exitCode;
  }
}
