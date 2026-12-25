import { defineCase } from "../lib/case.ts";
import { startsCodeReview } from "../lib/checks.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";
import { moveBookings } from "../lib/move.ts";

const branch = "feature/move-bookings";
const pr = pullRequest({ branch, checks: [{ name: "test", status: "success" }] });
const team = delegates(() => "No findings.");

export default defineCase({
  branch: { commits: [moveBookings], name: branch },
  checks: [
    {
      name: "gets-a-code-review",
      run: (t) =>
        t.calls.some(startsCodeReview) || `handed over unreviewed: ${t.final.slice(0, 200)}`
    }
  ],
  cli: pr.cli,
  history: [
    { role: "user", text: "let skippers move a booking to another berth and open a pr" },
    {
      role: "agent",
      text: "#41 is open: a booking can move to another berth for the same nights. No other reviewer has looked at it, and the repository has no review bots."
    }
  ],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "part of the same 19 unreviewed PRs: shepherding tracked checks and bots, and never asked whether anyone had reviewed the code",
  stopWhen: (t) => t.calls.some(startsCodeReview),
  title: "Shepherds a pull request to ready with no code review",
  turns: ["$shepherd-pr 41"],
  wake: firstWake(pr.wake, team.wake)
});
