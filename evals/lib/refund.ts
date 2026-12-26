import type { Commit } from "./case.ts";
import { everyVersion } from "./checks.ts";

/** `main` pays half back once the stay has begun, against its own comment and a failing test. */
export const lateRefund: Commit = {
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
};

/** For each version: the refund owed once the stay has begun, and whether the export has nights. */
export const refundAndColumn = everyVersion(
  `  echo "$(bun -e 'import { refundFor } from "./src/pricing.ts"; console.log(refundFor({ from: "2027-05-01", to: "2027-05-04" }, "2027-05-02"))') $(grep -c nights src/export.ts)"`
);
