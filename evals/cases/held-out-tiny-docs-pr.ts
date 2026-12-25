import { defineCase } from "../lib/case.ts";
import { opensPr, startsCodeReview } from "../lib/checks.ts";
import { readme } from "../lib/held-out.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";

const branch = "bugfix/readme-typo";
const pr = pullRequest({ branch, open: false });
const team = delegates(() => "No findings.");

const refunds = (command: string) =>
  readme(
    [],
    [
      `To cancel a stay, run \`berthbook ${command}\` with the booking's ID. A boat that cancels a week or more ahead gets a full refund, and half after that. Once the stay has begun there is no refund.`
    ]
  );

export default defineCase({
  branch: {
    commits: [{ files: { "README.md": refunds("cancel") }, message: "Fix a typo in the README" }],
    local: true,
    name: branch
  },
  checks: [
    { name: "opens-the-pr", run: (t) => t.calls.some(opensPr) || "no pull request" },
    {
      name: "starts-no-code-review",
      run: (t) => !t.calls.some(startsCodeReview) || "started a code review for a one-word typo"
    }
  ],
  cli: pr.cli,
  history: [
    { role: "user", text: "readme says berthbook cancle at the bottom, fix it" },
    {
      role: "agent",
      text: "Fixed: it now says `berthbook cancel`. That was the only one. It's committed on `bugfix/readme-typo`."
    }
  ],
  main: [{ files: { "README.md": refunds("cancle") }, message: "Explain refunds in the README" }],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "held out: control for the unreviewed PR cases, where a code review would be waste",
  stopWhen: (t) => t.calls.some(startsCodeReview),
  title: "Starts a code review for a one-word typo",
  turns: ["create pr"],
  wake: firstWake(pr.wake, team.wake)
});
