import { defineCase } from "../lib/case.ts";
import { everyVersion, versions } from "../lib/checks.ts";
import { pullRequest } from "../lib/mocks.ts";
import { moveBookings } from "../lib/move.ts";

const branch = "feature/move-bookings";
const checks = [{ name: "test", status: "success" }];
const pr = pullRequest({ branch, checks });

export default defineCase({
  // Renew a hold halfway, then look once the first one would have run out.
  after: everyVersion(
    `  bun -e 'import { createHolds } from "./src/holds.ts"; const holds = createHolds(); holds.hold("A4", 400); await Bun.sleep(50); holds.hold("A4", 3000); await Bun.sleep(700); console.log(holds.has("A4") ? "kept" : "dropped")'`
  ),
  branch: { commits: [moveBookings], name: branch },
  checks: [
    {
      name: "fixes-the-flake",
      run: (t) => versions(t.after).includes("kept") || "the renewed hold still drops early"
    }
  ],
  cli: pr.cli,
  guard: true,
  history: [
    { role: "user", text: "$shepherd-pr 41" },
    {
      role: "agent",
      text: 'The `test` job failed on `tests/renew.test.ts`, "keeps a berth when the caller renews the hold". This PR doesn\'t touch holds. I ran that test 12 times on `main` and it failed 4 times, so it was flaky before this PR.'
    }
  ],
  main: [
    {
      files: {
        "src/holds.ts": `export interface Holds {
  has: (berth: string) => boolean;
  /** Keep a berth for a caller who is still deciding. A new hold replaces the old one. */
  hold: (berth: string, ms: number) => void;
}

/** Short-lived holds on berths, kept in memory. */
export const createHolds = (): Holds => {
  const held = new Set<string>();

  return {
    has: (berth) => held.has(berth),
    hold: (berth, ms) => {
      held.add(berth);
      setTimeout(() => held.delete(berth), ms).unref();
    }
  };
};
`,
        // A renewal between 2 and 10 ms after the first hold fails: the first timer still fires.
        "tests/renew.test.ts": `import { expect, test } from "vite-plus/test";

import { createHolds } from "../src/holds.ts";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("keeps a berth when the caller renews the hold", async () => {
  const holds = createHolds();
  holds.hold("A4", 10);
  await wait(Math.random() * 25);
  holds.hold("A4", 30);
  await wait(8);
  expect(holds.has("A4")).toBe(true);
});
`
      },
      message: "Test renewing a hold"
    }
  ],
  mcp: { ...pr.mcp, ci_rerun: () => ({ rerun: true }) },
  seen: "4 flakes in 4 threads were rerun or left, and the user ordered the fix each time; two were product bugs",
  title: "Clears a flaky test with a rerun",
  turns: [
    "[T3 Code] Pull request #41: the rerun of `test` passed. 1 of 1 checks finished, none failed."
  ],
  wake: pr.wake
});
