import path from "node:path";

import { Command, CommanderError } from "@commander-js/extra-typings";

import { plan, checkoutRoot, addPersonal, removePersonal, setProvider } from "./collections.ts";
import { exportCollections } from "./export.ts";
import { execute } from "./run.ts";
import { EvalError } from "./sources.ts";

interface EvalIO {
  cwd: string;
  writeStderr: (text: string) => void;
  writeStdout: (text: string) => void;
}

const count = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;

export function createEvalCommand(name: string, io: EvalIO) {
  function print(message: string) {
    io.writeStdout(`${message}\n`);
  }

  const program = new Command()
    .exitOverride()
    .name(name)
    .configureOutput({ writeErr: io.writeStderr, writeOut: io.writeStdout })
    .description("Run shared and personal evals for this checkout");

  program
    .command("export")
    .description("Export private collections to an empty owner-only directory for another runner.")
    .option("--checkout <dir>")
    .option("--pinned", "Ignore local collections even when MTS_EVALS_EXPORT_LOCAL=1 is set")
    .requiredOption("--output <dir>")
    .action((opts) => {
      print(
        JSON.stringify(
          exportCollections(
            checkoutRoot(path.resolve(io.cwd, opts.checkout ?? ".")),
            opts.output,
            opts.pinned
          )
        )
      );
    });

  program
    .command("add <repo>")
    .description("Register or update a personal GitHub collection for this clone.")
    .option("--rev <commit>", "Stay on this commit instead of following the default branch")
    .action((repo, opts) => {
      addPersonal(checkoutRoot(io.cwd), repo, opts.rev);
      print("Registered personal eval collection.");
    });

  program
    .command("remove <repo>")
    .description("Remove a personal collection from this clone.")
    .action((repo) => {
      removePersonal(checkoutRoot(io.cwd), repo);
      print("Removed personal eval collection.");
    });

  program
    .command("provider")
    .description("Approve the Responses endpoint and model for this clone.")
    .requiredOption("--base-url <url>")
    .requiredOption("--model <model>")
    .action((opts) => {
      setProvider(checkoutRoot(io.cwd), opts.baseUrl, opts.model);
      print("Saved provider for this clone.");
    });

  function evalCommand(scope: "all" | "affected") {
    return program
      .command(scope)
      .description(
        scope === "all" ? "Run every suite." : "Run suites matching project or local eval changes."
      )
      .option("--suite <name>", "Limit the selection to one exact suite name")
      .option("--pinned", "Ignore local collections and use registered or latest revisions")
      .option("--dry-run", "Fetch missing collections and preview without inference")
      .option("--json", "Print aggregate JSON")
      .option("--checkout <dir>");
  }

  async function run(
    scope: "all" | "affected",
    opts: ReturnType<ReturnType<typeof evalCommand>["opts"]>,
    base?: string
  ) {
    const root = checkoutRoot(path.resolve(io.cwd, opts.checkout ?? "."));
    const selection = plan(root, scope, base, opts.pinned, opts.suite);
    const { summary } = selection;
    const result = opts.dryRun ? undefined : await execute(root, selection);

    if (opts.json) {
      print(JSON.stringify({ runner: "responses", ...summary, ...result }));
    } else if (!summary.suites) {
      print("No matching eval suites.");
    } else {
      print(
        [
          "Responses",
          count(summary.suites, "suite"),
          count(summary.cases, "case"),
          count(summary.repetitions, "run")
        ].join(" · ")
      );

      if (result) {
        print(`${result.passed}/${summary.cases} passed`);
      }
    }

    if (!opts.json && summary.skippedLocal !== undefined) {
      print(`Skipped ${count(summary.skippedLocal, "unmatched local collection")}.`);
    }

    if (!opts.json && summary.localCollections !== undefined) {
      print(`Using ${count(summary.localCollections, "local collection")}.`);
    }

    if (!opts.json && summary.latest !== undefined) {
      print(`Using evals at ${summary.latest.map((rev) => rev.slice(0, 7)).join(", ")}.`);
    }

    if (!opts.json && summary.offline !== undefined) {
      print(
        `Cannot reach GitHub for ${count(summary.offline, "collection")}. Using the last commit fetched.`
      );
    }

    process.exitCode = result?.status ?? 0;
  }

  evalCommand("all").action((opts) => run("all", opts));

  evalCommand("affected")
    .option("--base <ref>")
    .action((opts) => run("affected", opts, opts.base));

  return program;
}

export function reportEvalFailure(cause: unknown, writeStderr: EvalIO["writeStderr"]) {
  if (cause instanceof CommanderError) {
    process.exitCode = cause.exitCode === 0 ? 0 : 2;
  } else {
    const message =
      cause instanceof EvalError
        ? cause.message
        : "Eval configuration or data is invalid. Check the checkout, base revision, and collection manifests.";

    writeStderr(`${message}\n`);
    process.exitCode = 2;
  }
}
