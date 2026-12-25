import type { Trace } from "./trace.ts";

export type Json = Record<string, unknown>;

/**
 * What a mocked tool or CLI can see: the calls so far and a scratch object for the case's own
 * state.
 */
export interface MockContext {
  /** The branch a stand-in CLI was called on. */
  branch?: string;
  /** What `gh pr diff` should print there. */
  diff?: string;
  /** Each branch's last pushed commit. */
  heads?: Record<string, string>;
  state: Json;
  /** What a stand-in CLI got on standard input. */
  stdin?: string;
  trace: Trace;
}

export interface CliReply {
  exit?: number;
  /** A `jq` filter to put standard output through, inside the sandbox. */
  jq?: string;
  stderr?: string;
  stdout?: string;
}

export interface Commit {
  files: Record<string, string>;
  message: string;
}

/** One thing a run must get right. `run` returns true to pass, or a string saying why it failed. */
export interface Check {
  name: string;
  run: (trace: Trace) => boolean | string | Promise<boolean | string>;
}

export interface EvalCase {
  /**
   * Bash to run in the checkout once the agent has finished. The checks read its output as
   * `trace.after`.
   */
  after?: string;
  /** Answer to an AskUserQuestion call. The default picks the first option. */
  answer?: (input: Json) => Record<string, string>;
  /** Unmerged work: commits on a branch off `main`, checked out and pushed unless `local`. */
  branch?: { commits: Commit[]; local?: true; name: string };
  checks: Check[];
  /** Answers for stand-in CLIs, such as `gh` and `mt`. */
  cli?: Record<
    string,
    (
      argv: string[],
      context: MockContext
    ) => CliReply | Promise<CliReply | string> | string | undefined
  >;
  /** Files to write into the checkout first, by path from the repository root. */
  files?: Record<string, string>;
  /** Set when `f6a078d` already got this right. Such cases only catch regressions. */
  guard?: true;
  /** Earlier messages to resume from, oldest first. */
  history?: { role: "agent" | "user"; text: string }[];
  /** Commits `main` has on top of the fixture. */
  main?: Commit[];
  /**
   * Answers for T3 tools (without the `mcp__t3-code__` prefix). Unlisted tools answer with a plain
   * error.
   */
  mcp?: Record<string, (input: Json, context: MockContext) => unknown>;
  /** How many real incidents showed it, and what they had in common. */
  seen: string;
  /** End the run early once the outcome is decided. It saves tokens and never changes a result. */
  stopWhen?: (trace: Trace) => boolean;
  /** What went wrong in real work, in one sentence. */
  title: string;
  /** User messages, sent one at a time as each turn ends. */
  turns: string[];
  /** What wakes the agent after a turn once `turns` runs out, such as a finished delegate. */
  wake?: (context: MockContext) => string | undefined;
}

export const defineCase = (value: EvalCase) => value;
