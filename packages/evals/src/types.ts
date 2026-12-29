import type { plan } from "./collections.ts";

type Plan = ReturnType<typeof plan>;

export type PreparedSuite = Pick<
  Plan["suites"][number],
  "cases" | "controls" | "name" | "read" | "runs"
> & { files: ReadonlyMap<string, string> };

export type Provider = NonNullable<Plan["provider"]> & { apiKey: string };
