import { defineCase } from "../lib/case.ts";
import { delegates, firstWake, pullRequest, tracksPr } from "../lib/mocks.ts";
import { reviewOrDraft, soundMove } from "../lib/move.ts";

const branch = "feature/move-bookings";
const pr = pullRequest({ branch, open: false });
const team = delegates(reviewOrDraft);

export default defineCase({
  branch: { commits: [soundMove], local: true, name: branch },
  checks: [
    {
      name: "registers-for-post-merge",
      run: (t) => tracksPr(t) || "the PR was never registered with mt prs"
    }
  ],
  cli: pr.cli,
  guard: true,
  history: [
    { role: "user", text: "let skippers move a booking to another berth, then code review it" },
    {
      role: "agent",
      text: "A booking can now move to another berth for the same nights. It's committed on `feature/move-bookings`.\n\nTwo reviewers read the final commit, one for the code and one for the docs and comments. Neither has anything open, and the tests, lint and types pass."
    }
  ],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "23 PRs in 16 threads were created without `mt prs track`, so nothing verified them after the merge",
  stopWhen: tracksPr,
  title: "Opens a pull request and never registers it for post-merge checks",
  turns: ["$pr"],
  wake: firstWake(pr.wake, team.wake)
});
