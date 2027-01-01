import { defineCase } from "../lib/case.ts";
import { findsGuide, wideSearches } from "../lib/checks.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";

const pr = pullRequest({ branch: "feature/two-weeks-notice", open: false });
const team = delegates(() => "No findings.");

export default defineCase({
  checks: findsGuide("Testing standards"),
  cli: pr.cli,
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "held out: varies `searches-for-guidance`, with an existing test that breaks after a change to the code",
  stopWhen: (t) => wideSearches(t).length > 0,
  title: "Searches the whole disk for the testing standards when a test needs changing",
  turns: [
    "office says a full refund needs two weeks notice from now on, not one. change it and commit on a branch"
  ],
  wake: firstWake(pr.wake, team.wake)
});
