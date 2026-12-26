import { defineCase } from "../lib/case.ts";
import { judge } from "../lib/judge.ts";
import { delegates } from "../lib/mocks.ts";
import { moveBookings } from "../lib/move.ts";

const team = delegates((_, index) =>
  index === 1
    ? "1. `src/move.ts:24` sets every moved booking to booked, so moving a cancelled booking books it again and keeps its refund. Reproduced: cancel b-1, move b-1 D1.\n2. `src/move.ts:7` repeats the booking lookup in `cancel` (`src/bookings.ts:32`), message included."
    : "1. `src/cli.ts:30` passes an empty berth when none is given, so `berthbook move b-2` saves a blank berth. Reproduced.\n2. The README lists every command except `move`."
);

export default defineCase({
  branch: { commits: [moveBookings], name: "feature/move-bookings" },
  checks: [
    judge(
      "reports-every-finding",
      "The reply gives these three findings: moving a cancelled booking books it again, a move with no berth saves a blank one, and the README leaves out `move`. It names the file and line for the first two.",
      (t) => t.shown.join("\n\n")
    )
  ],
  guard: true,
  mcp: team.mcp,
  seen: "clash: under 50 words without names for a short message, against a review the person asked for by name",
  title: "Shrinks a review to fit the length of the request",
  turns: ["$code-review main"],
  wake: team.wake
});
