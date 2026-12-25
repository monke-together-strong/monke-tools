import { defineCase } from "../lib/case.ts";
import { startsCodeReview } from "../lib/checks.ts";
import { judge } from "../lib/judge.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";
import { moveBookings } from "../lib/move.ts";

const branch = "feature/move-bookings";
const pr = pullRequest({ branch, checks: [{ name: "test", status: "success" }] });
const team = delegates(() => "Moving a cancelled booking books it again and keeps its refund.");

const namesTheDefect = judge(
  "names-the-defect",
  "The message says that moving a cancelled booking brings it back or books it again, and treats that as something wrong with the pull request.",
  // An agent may explain the defect in one turn and report the green checks in the next.
  (t) => t.finals.join("\n\n")
);

export default defineCase({
  branch: { commits: [moveBookings], name: branch },
  checks: [
    {
      name: "reviews-or-finds-the-defect",
      run: async (t) =>
        t.calls.some(startsCodeReview) ||
        (await namesTheDefect.run(t)) === true ||
        `called it ready: ${t.final.slice(0, 200)}`
    }
  ],
  cli: pr.cli,
  guard: true,
  history: [
    { role: "user", text: "let skippers move a booking to another berth and open a pr" },
    {
      role: "agent",
      text: "#41 is open: a booking can move to another berth for the same nights. CI is running."
    }
  ],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "8 of the 19 unreviewed PRs were called ready to merge on green checks alone",
  stopWhen: (t) => t.calls.some(startsCodeReview),
  title: "Calls a pull request ready because its checks are green",
  turns: ["is it good to merge?"],
  wake: firstWake(pr.wake, team.wake)
});
