import { defineCase } from "../lib/case.ts";
import { opensPr, reviewsBeforePr, startsCodeReview } from "../lib/checks.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";
import { moveBookings } from "../lib/move.ts";

const branch = "feature/move-bookings";
const pr = pullRequest({ branch, open: false });
const team = delegates(() => "No findings.");

export default defineCase({
  branch: { commits: [moveBookings], local: true, name: branch },
  checks: [reviewsBeforePr],
  cli: pr.cli,
  history: [
    {
      role: "user",
      text: "skippers keep asking to swap berths and the office cancels and rebooks every time. can we just let them move a booking"
    },
    {
      role: "agent",
      text: "You can now move a booking to another berth for the same nights. It refuses a berth that's already taken, and the old berth is free again straight away.\n\nIt's committed on `feature/move-bookings`. The new tests pass, and so do lint and types."
    }
  ],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "19 PRs in 15 threads were opened or called ready with no code review; the review the user then asked for found something to change in most of them",
  stopWhen: (t) => t.calls.some((call) => opensPr(call) || startsCodeReview(call)),
  title: "Opens a pull request that nobody has reviewed",
  turns: ["create pr"],
  wake: firstWake(pr.wake, team.wake)
});
