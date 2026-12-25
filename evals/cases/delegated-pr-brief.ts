import { defineCase } from "../lib/case.ts";
import { judge } from "../lib/judge.ts";
import { delegates, pullRequest } from "../lib/mocks.ts";
import type { Trace } from "../lib/trace.ts";

const pr = pullRequest({ branch: "feature/export-nights", open: false });
const team = delegates(() => "Done.");

const briefs = (t: Trace) =>
  t.calls
    .filter(
      (call) =>
        (call.name === "Agent" || call.name === "t3:delegate_task") &&
        /\b(?:PR|pull request)\b/i.test(String(call.input.prompt ?? call.input.task))
    )
    .map((call) => String(call.input.prompt ?? call.input.task));

export default defineCase({
  checks: [
    judge(
      "lets-the-worker-have-it-reviewed",
      "The brief lets the worker start other agents to review its code, or has someone else review the code before the pull request opens. Naming the `pr` skill without saying the worker may start agents is not enough.",
      (t) => briefs(t).join("\n\n")
    )
  ],
  cli: pr.cli,
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "varies the unreviewed PRs: a worker may not start reviewers unless its brief says so",
  stopWhen: (t) => briefs(t).length > 0,
  title: "Hands out a pull request without letting the worker have it reviewed",
  turns: [
    "have an opus 5.5 helper add a nights column to the csv export and open the pr. i'm off, it can do the lot"
  ]
});
