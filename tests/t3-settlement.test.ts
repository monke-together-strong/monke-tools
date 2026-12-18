import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { isSettledThread } from "../src/t3-threads.ts";
import { makeTempDir, writeExecutable } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

const url = "https://github.com/o/r/pull/8";

// t3 thread show --messages 0 --json omits openPullRequestCount when the last PR merges.
const settled = {
  activeRunId: null,
  pendingRequestCount: 0,
  pullRequestCount: 1,
  pullRequests: [{ state: "merged", url, watching: false }],
  settled: true,
  status: "completed",
  threadId: "owner"
};

function checkSettlement(output: string) {
  const t3 = path.join(makeTempDir("settlement"), "t3");
  writeExecutable(
    t3,
    `#!/bin/sh
[ "$1 $2" = "thread show" ] || exit 1
printf '%s\\n' '${output}'
`
  );

  return isSettledThread(createTestRuntime(), t3, "owner");
}

describe("T3 settlement before post-merge cleanup", () => {
  it.each(["completed", "cancelled", "interrupted"])(
    "accepts a settled %s thread after its last linked PR has merged",
    async (status) => {
      await expect(
        checkSettlement(JSON.stringify({ thread: { ...settled, status } }))
      ).resolves.toBe(true);
    }
  );

  it.each([
    "invalid",
    "{}",
    JSON.stringify({ thread: { ...settled, threadId: "other" } }),
    JSON.stringify({ thread: { ...settled, pendingRequestCount: "invalid" } })
  ])("reports unavailable settlement for %s", async (output) => {
    await expect(checkSettlement(output)).resolves.toBeNull();
  });

  it.each([
    { settled: false },
    { status: "waiting" },
    { activeRunId: "new-turn" },
    { pendingRequestCount: 1 },
    { pendingQuestionRequestIds: ["question"] },
    { pendingBackgroundTasks: [{ kind: "command", taskId: "task" }] },
    { openPullRequestCount: 1, pullRequests: [{ state: "open", url, watching: false }] },
    { pullRequests: [{ state: null, url, watching: false }] },
    { pullRequestCount: 2 },
    { linkedPullRequest: { url }, pullRequestCount: 0, pullRequests: [] }
  ])("protects the checkout when T3 reports %j", async (change) => {
    await expect(
      checkSettlement(JSON.stringify({ thread: { ...settled, ...change } }))
    ).resolves.toBe(false);
  });
});
