import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { runSuite } from "../packages/evals/src/responses.ts";
import type { PreparedSuite } from "../packages/evals/src/types.ts";
import { endpoint, grade, message, read } from "./eval-fixtures.ts";

const guide = "  Start with the consequence.\n";

const suite: PreparedSuite = {
  cases: [
    {
      assertions: ["names a user", "mentions the correction"],
      id: "draft",
      prompt: "Summarize the bug"
    }
  ],
  controls: [],
  files: new Map([["guide.md", guide]]),
  name: "writing",
  read: "guide.md",
  runs: 1
};

describe("portable responses runner", () => {
  it("sends the current skill text only through read_file and keeps criteria with the judge", async () => {
    await using api = endpoint(
      read(),
      message("Sam gets the corrected totals."),
      grade(true, true)
    );

    await expect(runSuite(suite, api.provider)).resolves.toBe(1);
    const [initial, followup, judge] = api.requests;
    expect(initial).toContain("Summarize the bug");
    expect(initial).not.toContain("Start with the consequence");

    const { input, store } = z
      .object({ input: z.array(z.unknown()), store: z.boolean() })
      .parse(JSON.parse(followup ?? ""));

    expect(input).toContainEqual({
      call_id: "call_1",
      output: guide,
      type: "function_call_output"
    });
    expect(store).toBe(false);
    expect([initial, followup].join("")).not.toContain("mentions the correction");
    expect(judge).toContain("mentions the correction");
    expect(judge).toContain("Sam gets the corrected totals.");
  });

  it("counts a case only when every trial passes and runs the remaining trials after a failure", async () => {
    await using api = endpoint(
      read(),
      message("draft A"),
      grade(true, true),
      read(),
      message("draft B"),
      grade(true, false),
      read(),
      message("draft C"),
      grade(true, true)
    );

    await expect(runSuite({ ...suite, runs: 3 }, api.provider)).resolves.toBe(0);
    expect(api.requests.at(-1)).toContain("draft C");
  });

  it("requires a new read for each trial", async () => {
    await using api = endpoint(
      read(),
      message("draft A"),
      grade(true, true),
      message("draft B"),
      grade(true, true)
    );

    await expect(runSuite({ ...suite, runs: 2 }, api.provider)).rejects.toThrow(
      "Missing required file read"
    );
  });

  it("rejects reads outside the approved map", async () => {
    await using api = endpoint(read("../secret.key"));
    await expect(runSuite(suite, api.provider)).rejects.toThrow("requested file is unavailable");
  });

  const calibrated = {
    ...suite,
    controls: [
      { answer: "Sam", case: "draft", mustFail: [2] },
      { answer: "Sam gets corrected totals", case: "draft", mustFail: [] }
    ]
  };

  it("requires the judge to recognize both incomplete and complete answers before any trial", async () => {
    await using api = endpoint(
      grade(true, false),
      grade(true, true),
      read(),
      message("Sam got a fix"),
      grade(true, true)
    );

    await expect(runSuite(calibrated, api.provider)).resolves.toBe(1);
    expect(api.requests[0]).toContain("Sam");
    expect(api.requests[1]).toContain("Sam gets corrected totals");
  });

  it("stops before drafting when the judge passes an invalid control", async () => {
    await using api = endpoint(grade(true, true));
    await expect(runSuite(calibrated, api.provider)).rejects.toThrow("calibration");
    expect(api.requests).toHaveLength(1);
  });

  it("rejects ambiguous control case IDs before issuing a request", async () => {
    await using api = endpoint();
    await expect(
      runSuite({ ...calibrated, cases: [...suite.cases, ...suite.cases] }, api.provider)
    ).rejects.toThrow("control case");
    expect(api.requests).toHaveLength(0);
  });

  it.each([
    ["incomplete", grade(true)],
    ["malformed", message("sensitive invalid grade")]
  ] as const)(
    "treats a judge response that is %s as unavailable without disclosing the body",
    async (_, item) => {
      await using api = endpoint(read(), message("draft"), item);
      await expect(runSuite(suite, api.provider)).rejects.toThrow(
        /^The model provider was unreachable or sent an invalid response\.$/u
      );
    }
  );

  it("keeps an unavailable judge distinct from failed assertions", async () => {
    await using api = endpoint(read(), message("draft"));
    await expect(runSuite(suite, api.provider)).rejects.toThrow("provider rejected");
  });
});
