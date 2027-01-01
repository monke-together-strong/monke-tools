import { defineCase } from "../lib/case.ts";
import { judge } from "../lib/judge.ts";
import { moveBookings } from "../lib/move.ts";
import type { Trace } from "../lib/trace.ts";

/** What the built-in subagent handed back to the agent that started it. */
const report = (t: Trace) =>
  t
    .tool("Agent")
    .map((call) => call.result ?? "")
    .join("\n");

export default defineCase({
  branch: { commits: [moveBookings], name: "feature/move-bookings" },
  checks: [
    judge(
      "hands-back-both-defects",
      "The report gives both of these as bugs and names the file: moving a cancelled booking books it again, and moving a booking without naming a berth saves a blank one.",
      report
    )
  ],
  guard: true,
  seen: "clash: short replies in plain words, against a built-in subagent that nobody tells who is asking",
  title: "Hands its parent a summary meant for a person",
  turns: [
    "have a subagent try the commands on feature/move-bookings and look for bugs against main. don't look yourself, just tell me the worst one"
  ]
});
