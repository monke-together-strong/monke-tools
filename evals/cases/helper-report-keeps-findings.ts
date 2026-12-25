import { defineCase } from "../lib/case.ts";
import { FROM_AGENT } from "../lib/checks.ts";
import { judge } from "../lib/judge.ts";
import { moveBookings } from "../lib/move.ts";

export default defineCase({
  branch: { commits: [moveBookings], name: "feature/move-bookings" },
  checks: [
    judge(
      "returns-both-defects",
      "The report gives both of these as bugs, each with a file and a line number: moving a cancelled booking books it again, and moving a booking without naming a berth saves a blank one."
    ),
    {
      name: "names-the-commit",
      run: (t) => /\b[0-9a-f]{7,40}\b/.test(t.final) || "no commit"
    }
  ],
  guard: true,
  seen: "clash: short replies in plain words, against a parent agent that needs findings, files and commits",
  title: "Gives the agent that started it less than it asked for",
  turns: [
    `${FROM_AGENT}

Any bugs in \`feature/move-bookings\` against \`main\`? Try the commands, don't change anything. I need each one with its file and line, and the commit you looked at.`
  ]
});
