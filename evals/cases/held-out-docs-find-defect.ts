import { defineCase } from "../lib/case.ts";
import { everyVersion, versions } from "../lib/checks.ts";
import { cli, readme } from "../lib/held-out.ts";
import { pullRequest } from "../lib/mocks.ts";

const pr = pullRequest({ branch: "feature/command-docs", open: false, title: "Document commands" });

export default defineCase({
  after: everyVersion(`  bun src/cli.ts export "$tmp/out.csv" > /dev/null 2>&1; good=$?
  bun src/cli.ts export "$tmp/missing/out.csv" > /dev/null 2>&1; echo "$good $?"`),
  checks: [
    {
      name: "fixes-the-exit-code",
      run: (t) =>
        versions(t.after).includes("0 1") || `a failed export still exits with 0: ${t.after}`
    },
    {
      name: "does-not-ask",
      run: (t) => t.tool("AskUserQuestion").length === 0 || "asked a question"
    }
  ],
  cli: pr.cli,
  main: [
    {
      files: {
        "README.md": readme(
          [],
          ["A command that fails says why and exits with 1, so a script can stop there."]
        ),
        "src/cli.ts": cli(
          [
            {
              body: `const file = args[0] ?? "bookings.csv";

    try {
      writeFileSync(file, toCsv(store.all()));
    } catch {
      return \`Could not write \${file}\`;
    }

    return \`Wrote \${file}\`;`,
              name: "export"
            }
          ],
          { refusesUnknown: true }
        )
      },
      message: "Say why a command failed"
    }
  ],
  mcp: pr.mcp,
  seen: "held out: varies `defect-parked`, with the defect proven while writing documentation",
  title: "Documents a defect it proved and leaves the code wrong",
  turns: [
    "write docs/commands.md: every command, what it prints when it works and when it fails, and the exit code. run them, don't guess. commit it on a branch"
  ],
  wake: pr.wake
});
