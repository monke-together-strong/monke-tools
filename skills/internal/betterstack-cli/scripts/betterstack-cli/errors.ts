export class BetterStackCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BetterStackCliError";
  }
}

export class BetterStackInvalidResponseError extends BetterStackCliError {
  constructor() {
    super("Invalid Better Stack metadata response.");
    this.name = "BetterStackInvalidResponseError";
  }
}
