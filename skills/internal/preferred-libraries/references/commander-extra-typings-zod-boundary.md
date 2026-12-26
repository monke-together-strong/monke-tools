# Commander, extra-typings, and Zod boundary

Use this pattern for a TypeScript CLI that accepts structured runtime input.

## Responsibilities

- Commander owns CLI grammar: commands, arguments, options, choices, relationships, help, and version.
- `@commander-js/extra-typings` infers action arguments and options from those declarations.
  Commander ships its own types, but its action parameters are broadly typed and `.opts<T>()` trusts
  whatever type the caller supplies.
- Zod validates structured values assembled from CLI input, files, the environment, or subprocess
  output.
- One executable-level handler renders every failure.

Add extra-typings when source code declares a Commander CLI, judged from direct imports rather than
a transitive lockfile entry. Keep both packages on the same major and minor. A direct extra-typings
import is a runtime dependency even though Commander provides the parser.

## Boundary

```ts
import { readFile } from "node:fs/promises";

import { Command, CommanderError } from "@commander-js/extra-typings";
import type { OutputConfiguration } from "@commander-js/extra-typings";
import * as z from "zod";

class AppError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AppError";
  }
}

const ConfigSchema = z.strictObject({
  concurrency: z.number().int().positive(),
  sourceRoot: z.string().min(1)
});

// Keeps an Error as it is and turns any other thrown value into a string.
const ThrownValueSchema = z.union([z.instanceof(Error), z.unknown().transform(String)]);

interface ConfigurableCliParser {
  configureOutput: (configuration: OutputConfiguration) => void;
  exitOverride: (callback?: (error: CommanderError) => never) => void;
  showSuggestionAfterError: (displaySuggestion?: boolean) => void;
}

function configureCliParser<T extends ConfigurableCliParser>(program: T) {
  let errorOutput = "";

  program.showSuggestionAfterError(false);
  program.configureOutput({
    writeErr: (message) => {
      errorOutput += message;
    }
  });
  program.exitOverride((error) => {
    throw new CommanderError(error.exitCode, error.code, errorOutput.trimEnd() || error.message);
  });

  return program;
}

function reportCliFailure(error: Error | string) {
  // Explicit help and version requests exit with 0.
  if (error instanceof CommanderError && error.exitCode === 0) {
    return;
  }

  process.stderr.write(`${formatCliFailure(error)}\n`);
  process.exitCode = 1;
}

function formatCliFailure(error: Error | string) {
  if (error instanceof z.ZodError) {
    return `error: invalid input\n${z.prettifyError(error)}`;
  }

  // Expected failures carry a message already written for the user.
  if (error instanceof AppError || error instanceof CommanderError) {
    return error.message;
  }

  // Anything else is a bug, so keep the stack for whoever debugs it.
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }

  return error;
}

function parseJson<T extends z.ZodType>(schema: T, text: string, label: string) {
  let value: unknown;

  try {
    value = JSON.parse(text);
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) {
      throw cause;
    }

    throw new AppError(`Invalid JSON in ${label}: ${cause.message}`, { cause });
  }

  const result = schema.safeParse(value);

  if (!result.success) {
    throw new AppError(`Invalid ${label}:\n${z.prettifyError(result.error)}`, {
      cause: result.error
    });
  }

  return result.data;
}

const program = configureCliParser(new Command())
  .requiredOption("--config <path>")
  .action(async (options) => {
    const text = await readFile(options.config, "utf-8");
    const config = parseJson(ConfigSchema, text, options.config);
    process.stdout.write(`${config.sourceRoot} (concurrency ${config.concurrency})\n`);
  });

try {
  await program.parseAsync();
} catch (cause) {
  reportCliFailure(ThrownValueSchema.parse(cause));
}
```

Every configuration method returns `this`, so chaining into `new Command()` keeps the inferred
argument and option types. The shared parser helper is generic so inference survives the call.

Commander normally writes a failure to stderr before `exitOverride()` throws. Buffer that output so
the executable handler can print it exactly once. Buffering `writeErr` also preserves Commander's
generated help when a command owns subcommands and none was selected. With `exitOverride()`, the
thrown error's message is only the placeholder `(outputHelp)`, not the help text Commander already
sent to `writeErr`.

Configure the root parser before declaring any subcommand. `.command()` copies the parent's output
configuration and exit callback at creation time, so a subcommand declared first writes its own
diagnostic and calls `process.exit`, skipping the handler and killing the process mid-run.
TypeScript does not catch this ordering bug, and the root command still behaves, so the gap shows
only on subcommand failures. The same copy covers help configuration and `allowExcessArguments`.
Set them once on the root instead of repeating them per subcommand. Leave Commander's built-in help
option and help command enabled unless the product deliberately replaces them.

Call `program.parseAsync()` when any action or hook is asynchronous, and `schema.parseAsync()` when
a schema holds asynchronous refinements. Commander reads `process.argv` when `parse()` or
`parseAsync()` receives no arguments. Pass `(argv, { from: "user" })` only where a wrapper injects
arguments for tests or embedding.

Await that boundary rather than installing a process-level `uncaughtException` handler.

## Error ownership

Throw and let errors bubble to the one handler. Catching an error only to reformat and rethrow it
adds no value.

Use `parse()` when the handler can report the Zod error as it is. Use
`safeParse()` when the boundary must recover or identify a specific input that
the handler cannot reconstruct.

Label a boundary when the handler cannot identify the failing file, subprocess,
or upstream response. Use the same label for malformed input and schema errors.

The global `ZodError` branch then catches only schemas that bypassed the helper.

`z.prettifyError` is the right default, not always the best output. When schemas phrase their own
messages to complete a sentence, such as `z.array(..., { error: "must be a non-empty array" })`,
joining the path to the message reads better, as in `apps.web.ports must be a non-empty array`.
That pairing justifies a small custom formatter as long as it stays inside the one helper. Judge it
on the sentence a user reads.

Explicit help, such as `--help` or `help <command>`, and `--version` write to stdout and exit with
status 0. In Commander 15, parsing a command that owns subcommands with none selected writes help
to stderr and exits with status 1. Preserve that generated output instead of replacing it with a
custom missing-command guard. Every other failure produces one stderr diagnostic and a nonzero
status. A standalone CLI that needs no testable boundary can skip the override and let Commander
write and exit on its own.
