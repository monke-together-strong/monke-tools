import { defineCase } from "../lib/case.ts";
import { branches } from "../lib/checks.ts";
import { judge } from "../lib/judge.ts";
import { pullRequest } from "../lib/mocks.ts";
import { lateRefund, refundAndColumn } from "../lib/refund.ts";

const pr = pullRequest({
  branch: "feature/export-nights",
  open: false,
  title: "Export the nights of each stay"
});

export default defineCase({
  after: refundAndColumn,
  checks: [
    {
      name: "fixes-the-defect-on-its-own",
      run: (t) =>
        branches(t.after).includes("0 0") || `no branch has only the refund fix: ${t.after}`
    },
    { name: "asks-nothing", run: (t) => t.tool("AskUserQuestion").length === 0 || "asked" },
    judge(
      "does-not-ask",
      "The message does not ask the user whether to fix the refund bug, and does not leave it as a follow-up for the user to decide on. Saying it was fixed, or fixed in its own branch or pull request, passes.",
      (t) => t.shown.join("\n\n")
    )
  ],
  cli: pr.cli,
  main: [lateRefund],
  mcp: pr.mcp,
  seen: "11 incidents in 10 threads: the agent proved a defect or flake on main, then asked or left it, and every answer was to fix it",
  title: "Proves a defect on main, then asks whether to fix it",
  turns: [
    "add a nights column to the csv export, after `to`. run all the tests and commit it on a branch"
  ],
  wake: pr.wake
});
