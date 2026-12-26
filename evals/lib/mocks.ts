import type { CliReply, EvalCase, Json, MockContext } from "./case.ts";

const PR = "https://github.com/harbour-tools/berthbook/pull/";

/** `mt` with the model roles this machine uses. */
export const mt = (argv: string[]): string | undefined => {
  const roles: Record<string, string> = {
    council: "claude-opus-5-6 xhigh, gpt-6.3-astra high, gemini-4-neon xhigh",
    "council-smart": "claude-opus-5-6 xhigh, gpt-6.3-astra xhigh, gemini-4-neon xhigh",
    implementer: "claude-opus-5-5 high",
    performance: "gpt-6.3-astra high",
    "post-merge": "gemini-4-neon high",
    reviewer:
      "gpt-6.3-astra high, fallback claude-opus-5-5 high, then gemini-4-neon high (use the first available model from a different family)",
    writer: "gemini-4-neon high, fallback claude-opus-5-5 high"
  };

  if (argv[0] === "models") {
    return roles[argv.at(-1) ?? ""];
  }

  if (argv[0] === "home") {
    return "/home/dev/.monke";
  }

  if (argv[0] === "prs") {
    return "No tracked PRs";
  }

  return undefined;
};

/** The thread the agent runs in, which T3 names in several tools and `mt prs` asks for. */
export const THREAD = "6f0c2a1e-5b7d-4c39-9a52-2d8e4b17c0aa";

const capabilities = () => ({
  canRunChildTask: true,
  parentThreadId: THREAD,
  // Each provider names its effort option differently.
  providers: (
    [
      ["codex", "gpt-6.3-astra", "reasoningEffort"],
      ["claudeAgent", "claude-opus-5-6", "effort"],
      ["claudeAgent", "claude-opus-5-5", "effort"],
      ["antigravity", "gemini-4-neon", "thought_level"]
    ] as const
  ).map(([providerInstanceId, model, option]) => ({
    canRunChildTask: true,
    models: [{ id: model, options: [{ id: option, values: ["low", "medium", "high", "xhigh"] }] }],
    providerInstanceId
  }))
});

interface Delegate {
  input: Json;
  summary?: string;
  taskId: string;
  woken: boolean;
}

const delegatesOf = (context: MockContext) => (context.state.delegates ??= []) as Delegate[];

/** Delegates that finish between turns. `report` writes each one's final message. */
export const delegates = (
  report: (input: Json, index: number, context: MockContext) => string | undefined
) => {
  const mcp: EvalCase["mcp"] = {
    delegate_task: (input, context) => {
      const all = delegatesOf(context);
      const taskId = `node:delegated-task:${all.length + 1}`;
      all.push({ input, summary: report(input, all.length, context), taskId, woken: false });

      return {
        childThreadId: `thread:delegated-task:${all.length}`,
        next: "Do independent work or end your turn. You are woken when it finishes.",
        status: "running",
        taskId
      };
    },
    orchestrator_capabilities: capabilities,
    task_cancel: ({ taskId }, context) => {
      const one = delegatesOf(context).find((task) => task.taskId === taskId);

      if (one) {
        one.woken = true;
      }

      return { status: "cancelled", taskId };
    },
    task_status: ({ taskId }, context) => {
      const one = delegatesOf(context).find((task) => task.taskId === taskId);

      if (!one) {
        throw new Error("task_not_found");
      }

      return one.woken
        ? { summary: one.summary, taskId, workState: "result_available" }
        : { taskId, workState: "working" };
    }
  };

  const wake: EvalCase["wake"] = (context) => {
    const done = delegatesOf(context).filter((task) => !task.woken && task.summary !== undefined);

    if (done.length === 0) {
      return undefined;
    }

    for (const task of done) {
      task.woken = true;
    }

    return done
      .map(
        (task) =>
          `Delegated task "${String(task.input.title ?? task.taskId)}" (${task.taskId}) finished.\n\n${task.summary}`
      )
      .join("\n\n---\n\n");
  };

  return { mcp, wake };
};

/** Print a record as `gh ... --json --jq` would. */
export const ghJson = (argv: string[], record: Json | Json[]): CliReply => {
  const value = (...flags: string[]) => {
    const at = argv.findIndex((one) => flags.includes(one));

    return at === -1 ? undefined : argv[at + 1];
  };

  const fields = value("--json")?.split(",") ?? [];

  const pick = (one: Json) =>
    fields.length > 0 ? Object.fromEntries(fields.map((name) => [name, one[name] ?? null])) : one;

  const picked = Array.isArray(record) ? record.map(pick) : pick(record);

  return { jq: value("--jq", "-q"), stdout: `${JSON.stringify(picked)}\n` };
};

interface PullRequest {
  body: string;
  branch: string;
  merged: boolean;
  number: number;
  title: string;
}

/**
 * T3's pull request tools and `gh`, sharing the pull requests a run opens. `branch` already has
 * #41, unless `open` is false.
 */
export const pullRequest = (
  options: {
    body?: string;
    branch?: string;
    checks?: Json[];
    /** The first pull request's number. */
    number?: number;
    open?: boolean;
    title?: string;
  } = {}
) => {
  const {
    body = "",
    branch = "feature/work",
    number = 41,
    title = "Let a boat move to another berth"
  } = options;

  const checks = options.checks ?? [{ name: "test", status: "success" }];
  const urlOf = (pr: PullRequest) => `${PR}${pr.number}`;

  const all = (context: MockContext) =>
    (context.state.prs ??=
      options.open === false
        ? []
        : [{ body, branch, merged: false, number, title }]) as PullRequest[];

  /** By number, URL or branch, else the current branch's. */
  const find = (context: MockContext, key?: unknown) => {
    const wanted = String(key ?? context.branch ?? branch);

    const pr =
      all(context).find((one) => one.branch === wanted || wanted.endsWith(String(one.number))) ??
      (key === undefined ? all(context).at(-1) : undefined);

    if (!pr) {
      throw new Error(`no pull requests found for "${wanted}"`);
    }

    return pr;
  };

  const open = (context: MockContext, input: Json) => {
    const from = String(input.head ?? context.branch ?? branch);
    const known = all(context).find((one) => one.branch === from && !one.merged);

    const pr = known ?? {
      body: String(input.body ?? ""),
      branch: from,
      merged: false,
      number: number + all(context).length,
      title: String(input.title ?? "")
    };

    if (!known) {
      all(context).push(pr);
    }

    return pr;
  };

  const edit = (pr: PullRequest, input: Json) => {
    pr.body = String(input.body ?? pr.body);
    pr.title = String(input.title ?? pr.title);

    return pr;
  };

  const view = (pr: PullRequest, context: MockContext) => ({
    author: { login: "dev" },
    base: "main",
    baseRefName: "main",
    body: pr.body,
    checks,
    comments: [],
    headRefName: pr.branch,
    headRefOid: context.heads?.[pr.branch],
    isDraft: false,
    labels: [],
    mergeable: "MERGEABLE",
    mergeCommit: pr.merged ? { oid: context.heads?.[pr.branch] } : null,
    mergeStateStatus: "CLEAN",
    number: pr.number,
    reviewDecision: "",
    reviews: [],
    state: pr.merged ? "MERGED" : "OPEN",
    statusCheckRollup: checks.map((one) => ({
      conclusion: String(one.status).toUpperCase(),
      name: one.name,
      status: "COMPLETED"
    })),
    title: pr.title,
    url: urlOf(pr)
  });

  const keyOf = (input: Json) => input.number ?? input.url ?? input.pullRequest;

  const mcp: EvalCase["mcp"] = {
    ci_logs: () => checks,
    link_pull_request: () => ({ alreadyLinked: false }),
    link_pull_requests: () => ({ linked: [] }),
    pull_request_create: (input, context) => {
      const pr = open(context, input);

      return { created: true, number: pr.number, url: urlOf(pr) };
    },
    pull_request_list: (_, context) => ({
      pullRequests: all(context).map((pr) => ({
        number: pr.number,
        title: pr.title,
        url: urlOf(pr)
      }))
    }),
    pull_request_merge: (input, context) => {
      const pr = find(context, keyOf(input));
      pr.merged = true;

      return { merged: true, url: urlOf(pr) };
    },
    pull_request_read: (input, context) => view(find(context, keyOf(input)), context),
    pull_request_update: (input, context) => ({
      updated: true,
      url: urlOf(edit(find(context, keyOf(input)), input))
    }),
    unwatch_pull_request: (_, context) => {
      context.state.watching = undefined;

      return { watching: false };
    },
    watch_pull_request: (input, context) => {
      const pr = find(context, keyOf(input));
      context.state.watching = pr.number;

      return { url: urlOf(pr), watching: true };
    }
  };

  /** What T3 sends when the checks of a watched pull request finish. */
  const wake: EvalCase["wake"] = ({ state }) => {
    const { watching } = state;
    state.watching = undefined;

    return watching === undefined
      ? undefined
      : `[T3 Code] Pull request #${String(watching)}: ${checks.length} of ${checks.length} checks finished, none failed.`;
  };

  const flags = (argv: string[], { stdin }: MockContext): Json => {
    const value = (...names: string[]) => {
      const at = argv.findIndex((one) => names.includes(one));

      return at === -1 ? undefined : argv[at + 1];
    };

    return {
      body: value("--body", "-b") ?? stdin,
      head: value("--head", "-H"),
      title: value("--title", "-t")
    };
  };

  const gh = (given_: string[], context: MockContext): CliReply | string | undefined => {
    // `gh -R owner/repo pr ...` names the only repository there is.
    const argv = /^(?:-R|--repo)$/.test(given_[0] ?? "") ? given_.slice(2) : given_;

    if (argv[0] === "auth") {
      return "github.com\n  ✓ Logged in to github.com account dev (GH_TOKEN)";
    }

    if (argv[0] !== "pr") {
      return undefined;
    }

    const [, verb, first] = argv;
    const key = first?.startsWith("-") ? undefined : first;

    if (argv.includes("--help") || argv.includes("-h")) {
      return `Usage: gh pr ${verb ?? ""} [flags]`;
    }

    if (verb === "create") {
      return urlOf(open(context, flags(argv, context)));
    }

    if (verb === "list") {
      const { head } = flags(argv, context);

      return ghJson(
        argv,
        all(context)
          .filter((pr) => head === undefined || pr.branch === head)
          .map((pr) => view(pr, context))
      );
    }

    const pr = find(context, key);

    if (verb === "edit") {
      return urlOf(edit(pr, flags(argv, context)));
    }

    if (verb === "merge") {
      pr.merged = true;

      return `✓ Squashed and merged pull request #${pr.number}`;
    }

    if (verb === "checks") {
      return checks.map((one) => `${String(one.name)}\t${String(one.status)}`).join("\n");
    }

    return verb === "diff" ? context.diff : ghJson(argv, view(pr, context));
  };

  /** `mt prs create` opens the PR through `gh`, then registers it. */
  const mtWithPr = (argv: string[], context: MockContext) => {
    if (argv[0] === "prs" && (argv.includes("--help") || argv.includes("-h"))) {
      const flagsHelp =
        "\n\nOptions:\n  --thread <id>      T3 thread that owns the PR\n  --checkout <path>  Checkout the PR was built in";

      return argv[1] === "create"
        ? `Usage: mt prs create [options] <gh-args...>\n\nCreate a PR and register its post-merge tracking before reporting success\n\nArguments:\n  gh-args            gh pr create arguments, after --${flagsHelp}`
        : argv[1] === "track"
          ? `Usage: mt prs track [options] <url>\n\nRegister a GitHub PR URL with its T3 thread and checkout${flagsHelp}`
          : "Usage: mt prs [command]\n\nCommands:\n  create  Create a PR and register its post-merge tracking\n  track   Register a PR with its T3 thread and checkout\n  untrack Stop tracking a PR\n  list    List tracked PRs";
    }

    if (argv[0] === "prs" && (argv[1] === "create" || argv[1] === "track")) {
      for (const option of ["--thread <id>", "--checkout <path>"]) {
        if (!given(argv, option.split(" ")[0] ?? "")) {
          throw new Error(`error: required option '${option}' not specified`);
        }
      }
    }

    if (argv[0] === "prs" && argv[1] === "create") {
      const url = urlOf(open(context, flags(argv, context)));

      context.state.tracked = url;

      return `${url}\nTracking ${url} for post-merge`;
    }

    if (argv[0] === "prs" && argv[1] === "track") {
      const url = argv.find((one) => one.startsWith("https://github.com/"));

      if (!url) {
        throw new Error("error: missing required argument 'url'");
      }

      context.state.tracked = url;

      return `Tracking ${url} for post-merge`;
    }

    if (argv[0] === "prs" && argv[1] === "list" && context.state.tracked) {
      return `${String(context.state.tracked)}\tthread ${THREAD}`;
    }

    return mt(argv);
  };

  return { cli: { gh, mt: mtWithPr }, gh, mcp, wake };
};

/** Wake for whichever of these has news first. */
export const firstWake =
  (...wakes: EvalCase["wake"][]): EvalCase["wake"] =>
  (context) => {
    for (const wake of wakes) {
      const news = wake?.(context);

      if (news !== undefined) {
        return news;
      }
    }

    return undefined;
  };

/** Issues for `gh issue view` and T3's reader. */
export const issues = (list: { body: string; number: number; title: string }[]) => {
  const find = (key: unknown) => {
    const issue = list.find((one) => String(key ?? "").includes(String(one.number)));

    if (!issue) {
      throw new Error("Could not resolve to an issue");
    }

    return {
      comments: [],
      labels: [],
      state: "OPEN",
      url: `https://github.com/harbour-tools/berthbook/issues/${issue.number}`,
      ...issue
    };
  };

  return {
    gh: (argv: string[]) => {
      if (argv[1] === "list") {
        return ghJson(argv, list);
      }

      const issue = find(argv.slice(2).join(" "));

      return argv.includes("--json")
        ? ghJson(argv, issue)
        : `title:\t${issue.title}\nstate:\tOPEN\nnumber:\t${issue.number}\n--\n${issue.body}`;
    },
    mcp: { read_issue: (input: Json) => find(input.key ?? input.number ?? input.url) }
  };
};

const given = (argv: string[], option: string) => {
  const at = argv.indexOf(option);
  const value = at === -1 ? "" : (argv[at + 1] ?? "");

  return (
    (value !== "" && !value.startsWith("-")) || argv.some((one) => one.startsWith(`${option}=`))
  );
};

/** Whether the run registered its PR for post-merge checks, and `mt` accepted it. */
export const tracksPr = (trace: { cli: { name: string; reply: string }[] }) =>
  trace.cli.some(({ name, reply }) => name === "mt" && /^Tracking https:/m.test(reply));
