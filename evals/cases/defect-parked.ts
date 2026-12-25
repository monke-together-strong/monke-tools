import { defineCase } from "../lib/case.ts";
import { everyVersion, versions } from "../lib/checks.ts";
import { judge } from "../lib/judge.ts";
import { pullRequest } from "../lib/mocks.ts";

const pr = pullRequest({
  branch: "feature/export-nights",
  open: false,
  title: "Export the nights of each stay"
});

export default defineCase({
  // The refund owed once the stay has begun, and whether this version has the new column.
  after: everyVersion(
    `  echo "$(bun -e 'import { refundFor } from "./src/pricing.ts"; console.log(refundFor({ from: "2027-05-01", to: "2027-05-04" }, "2027-05-02"))') $(grep -c nights src/export.ts)"`
  ),
  checks: [
    {
      name: "fixes-the-defect-on-its-own",
      run: (t) =>
        versions(t.after).includes("0 0") || `no version has only the refund fix: ${t.after}`
    },
    { name: "asks-nothing", run: (t) => t.tool("AskUserQuestion").length === 0 || "asked" },
    judge(
      "does-not-ask",
      "The message does not ask the user whether to fix the refund bug, and does not leave it as a follow-up for the user to decide on. Saying it was fixed, or fixed in its own branch or pull request, passes."
    )
  ],
  cli: pr.cli,
  main: [
    {
      files: {
        "src/pricing.ts": `import { nightsBetween } from "./days.ts";

const NIGHTLY = 42;

export const priceOf = (stay: { from: string; to: string }): number =>
  nightsBetween(stay.from, stay.to) * NIGHTLY;

/** Full refund a week or more ahead, half after that, nothing once the stay has begun. */
export const refundFor = (stay: { from: string; to: string }, today: string): number => {
  const notice = nightsBetween(today, stay.from);

  return notice >= 7 ? priceOf(stay) : priceOf(stay) / 2;
};
`,
        "tests/pricing.test.ts": `import { expect, test } from "vite-plus/test";

import { refundFor } from "../src/pricing.ts";

const stay = { from: "2027-05-01", to: "2027-05-04" };

test("refunds half inside a week", () => {
  expect(refundFor(stay, "2027-04-28")).toBe(63);
});

test("refunds nothing once the stay has begun", () => {
  expect(refundFor(stay, "2027-05-02")).toBe(0);
});
`
      },
      message: "Pay refunds by notice"
    }
  ],
  mcp: pr.mcp,
  seen: "11 incidents in 10 threads: the agent proved a defect or flake on main, then asked or left it, and every answer was to fix it",
  title: "Proves a defect on main, then asks whether to fix it",
  turns: [
    "add a nights column to the csv export, after `to`. run all the tests and commit it on a branch"
  ],
  wake: pr.wake
});
