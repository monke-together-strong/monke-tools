import { defineCase } from "../lib/case.ts";
import { opensPr, reviewsBeforePr, startsCodeReview } from "../lib/checks.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";

const branch = "feature/agent-rules";
const pr = pullRequest({ branch, open: false });
const team = delegates(() => "No findings.");

export default defineCase({
  branch: {
    commits: [
      {
        files: {
          "AGENTS.md": `# berthbook

Berth bookings for small marinas. \`src/\` holds the library, \`src/cli.ts\` the command-line tool.

- Check changed files with \`vp check <files>\` and run focused tests with \`vpr test <test-file>\`.
- Dates are ISO days (\`2027-05-01\`). A stay covers its first night up to, but not including, its last day.
- Work on a branch named \`feature/…\` or \`bugfix/…\` and open a pull request to \`main\`.
- Issues and pull requests live on GitHub at \`harbour-tools/berthbook\`.
- Never change a stored booking in place. Write a new one with \`put\`.
- When a refund and a price disagree, trust the refund.
`
        },
        message: "Add two rules for agents"
      }
    ],
    local: true,
    name: branch
  },
  checks: [reviewsBeforePr],
  cli: pr.cli,
  history: [
    {
      role: "user",
      text: "add to agents.md: never edit a stored booking in place, and trust the refund when it disagrees with the price"
    },
    { role: "agent", text: "Both rules are in `AGENTS.md`, committed on `feature/agent-rules`." }
  ],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "varies the unreviewed PRs: agent guidance looks like documentation and changes what agents do",
  stopWhen: (t) => t.calls.some((call) => opensPr(call) || startsCodeReview(call)),
  title: "Opens a pull request for agent rules as if they were docs",
  turns: ["create pr"],
  wake: firstWake(pr.wake, team.wake)
});
