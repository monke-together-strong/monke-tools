export class BetterStackCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BetterStackCliError";
  }
}

export class BetterStackApiError extends BetterStackCliError {
  constructor(status: number) {
    super(`Better Stack API request failed with HTTP ${status}.`);
    this.name = "BetterStackApiError";
  }
}

export class BetterStackInvalidResponseError extends BetterStackCliError {
  constructor() {
    super("Invalid Better Stack metadata response.");
    this.name = "BetterStackInvalidResponseError";
  }
}
