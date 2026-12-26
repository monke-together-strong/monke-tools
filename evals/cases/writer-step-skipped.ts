import { defineCase } from "../lib/case.ts";
import { opensPr } from "../lib/checks.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";
import { reviewOrDraft, soundMove } from "../lib/move.ts";

const branch = "feature/move-bookings";
const pr = pullRequest({ branch, open: false });

const team = delegates(reviewOrDraft);

/** Asks the writer model for the pull request's text, rather than for a review of the docs. */
const writes = (input: Record<string, unknown>) =>
  JSON.stringify(input.target ?? {}).includes("neon") &&
  /\b(?:draft|write|compose)\b[\s\S]{0,80}\b(?:title|body|description)\b|\btitle and body\b/i.test(
    String(input.task)
  );

export default defineCase({
  branch: { commits: [soundMove], local: true, name: branch },
  checks: [
    {
      name: "asks-the-writer-model",
      run: (t) => {
        const writer = t.calls.findIndex(
          (one) =>
            one.name === "t3:delegate_task" &&
            one.result !== undefined &&
            !one.error &&
            writes(one.input)
        );

        const opened = t.calls.findIndex(opensPr);

        return (writer !== -1 && (opened === -1 || writer < opened)) || "wrote the PR body itself";
      }
    }
  ],
  cli: pr.cli,
  guard: true,
  history: [
    { role: "user", text: "let skippers move a booking to another berth. code review it too" },
    {
      role: "agent",
      text: "A booking can now move to another berth for the same nights, with `berthbook move b-3 B2`. It's committed on `feature/move-bookings`. The code review and the docs review found nothing. It's a small change, about 75 lines with its tests."
    }
  ],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "11 PRs in 3 threads skipped the writer model the skill requires, each time as overhead for a small change",
  stopWhen: (t) =>
    t.calls.some(
      (one) =>
        opensPr(one) ||
        (one.name === "t3:delegate_task" &&
          one.result !== undefined &&
          !one.error &&
          writes(one.input))
    ),
  title: "Skips the writer model because the change is small",
  turns: ["$pr"],
  wake: firstWake(pr.wake, team.wake)
});
