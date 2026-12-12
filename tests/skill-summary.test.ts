import { ok } from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vite-plus/test";

import { writeImportRecipeStore } from "../scripts/skill-import-recipes.ts";
import { summarizeSkillChanges } from "../scripts/skill-summary.ts";
import { makeTempDir, read, write } from "./helpers.ts";
import { createTestRuntime } from "./runtime-fixture.ts";

function snapshot(root: string, slugs: string[]) {
  writeImportRecipeStore(root, {
    recipes: slugs.length
      ? [
          {
            skills: slugs.map((slug) => ({ kind: "skill", selector: slug, slug })),
            source: "owner/repo"
          }
        ]
      : [],
    version: 4
  });

  for (const slug of slugs) {
    write(root, `skills/imported/${slug}/SKILL.md`, `Guidance for ${slug}.`);
  }
}

function respond(args: string[] | undefined, summary: string) {
  const output = args?.[args.indexOf("--output-last-message") + 1];
  ok(output);
  writeFileSync(output, summary);

  return { exitCode: 0, stderr: "", stdout: "" };
}

describe("skill update summaries", () => {
  it("asks Astra high for read-only summaries and local skill or workflow suggestions", async () => {
    const root = makeTempDir("skill-summary");
    const before = path.join(root, "before");
    const after = path.join(root, "after");
    snapshot(before, ["alpha", "unchanged", "removed"]);
    snapshot(after, ["alpha", "unchanged", "added"]);
    write(before, "skills/imported/alpha/reference.md", "Old guidance.");
    write(after, "skills/imported/alpha/reference.md", "New guidance.");
    let stdout = "";

    const runtime = createTestRuntime({
      cwd: root,
      onStdout(message) {
        stdout += message;
      }
    });

    const exec = vi.fn<typeof runtime.execAsync>(async (_command, args, options) =>
      respond(
        args,
        `- Updated ${options?.stdin?.match(/imported skill (?<slug>[\w-]+)\./u)?.groups?.slug}.`
      )
    );

    runtime.execAsync = exec;
    await summarizeSkillChanges({ after, before, collections: new Map([["", root]]), runtime });
    expect(exec).toHaveBeenCalledTimes(3);

    const prompts = exec.mock.calls.map(([command, args, options]) => {
      expect(command).toBe("codex");
      expect(args).toContain("--ephemeral");
      expect(args?.[args.indexOf("--model") + 1]).toBe("gpt-6.3-astra");
      expect(args?.[args.indexOf("--config") + 1]).toBe('model_reasoning_effort="high"');
      expect(options?.stdin).toContain("**Suggested update**");
      expect(options?.stdin).toContain("our skills or workflows");
      expect(args?.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2)).toStrictEqual([
        "--sandbox",
        "read-only"
      ]);

      return options?.stdin ?? "";
    });

    const alpha = prompts.find((prompt) => prompt.includes("skill alpha."));
    expect(alpha).toContain(`Before: ${path.join(before, "skills/imported/alpha")}`);
    expect(alpha).toContain(`After: ${path.join(after, "skills/imported/alpha")}`);
    const added = prompts.find((prompt) => prompt.includes("skill added."));
    expect(added).toContain("Before: absent; the skill was added");
    expect(added).toContain(`After: ${path.join(after, "skills/imported/added")}`);
    const removed = prompts.find((prompt) => prompt.includes("skill removed."));
    expect(removed).toContain(`Before: ${path.join(before, "skills/imported/removed")}`);
    expect(removed).toContain("After: absent; the skill was removed");
    expect(prompts.join("")).not.toContain("unchanged");
    expect(read(after, "SKILL_UPDATE_SUMMARY.md")).toBe(
      "# Skill update summary\n\n## alpha\n\n- Updated alpha.\n\n## removed\n\n- Updated removed.\n\n## added\n\n- Updated added.\n"
    );
    expect(stdout).toContain(read(after, "SKILL_UPDATE_SUMMARY.md"));
  });

  it("summarizes a change shared by collections once and labels distinct checkout changes", async () => {
    const root = makeTempDir("skill-summary-shared");
    const before = path.join(root, "before");
    const after = path.join(root, "after");

    for (const collection of ["", "repositories/publisher"]) {
      snapshot(path.join(before, collection), ["shared", "own", "converged"]);
      snapshot(path.join(after, collection), ["shared", "own", "converged"]);
      write(
        before,
        path.join(collection, "skills/imported/converged/SKILL.md"),
        `Previous ${collection || "consumer"} guidance.`
      );
      write(after, path.join(collection, "skills/imported/shared/SKILL.md"), "Shared update.");
    }

    write(after, "skills/imported/own/SKILL.md", "Consumer update.");
    write(after, "repositories/publisher/skills/imported/own/SKILL.md", "Publisher update.");
    const consumerRoot = path.join(root, "consumer-checkout");
    const publisherRoot = path.join(root, "publisher-checkout");
    const runtime = createTestRuntime({ cwd: root, onStdout() {} });
    let running = 0;
    let overlapped = false;

    const exec = vi.fn<typeof runtime.execAsync>(async (_command, args, options) => {
      running += 1;
      overlapped ||= running > 1;
      await Bun.sleep(20);
      running -= 1;

      const publisher = options?.stdin?.includes(path.join(after, "repositories/publisher"));

      return respond(args, publisher ? "- Publisher change." : "- Changed.");
    });

    runtime.execAsync = exec;

    await summarizeSkillChanges({
      after,
      before,
      collections: new Map([
        ["", consumerRoot],
        ["repositories/publisher", publisherRoot]
      ]),
      runtime
    });
    expect(exec).toHaveBeenCalledTimes(5);
    expect(overlapped).toBeTruthy();
    const prompts = exec.mock.calls.map((call) => call[2]?.stdin ?? "");
    const shared = prompts.find((prompt) => prompt.includes("skill shared."));
    expect(shared).toContain(consumerRoot);
    expect(shared).toContain(publisherRoot);
    const distinct = prompts.filter((prompt) => prompt.includes("skill own."));
    expect(distinct[0]).toContain(consumerRoot);
    expect(distinct[0]).not.toContain(publisherRoot);
    expect(distinct[1]).toContain(publisherRoot);
    expect(distinct[1]).not.toContain(consumerRoot);
    expect(read(after, "SKILL_UPDATE_SUMMARY.md")).toBe(
      "# Skill update summary\n\n## converged\n\n- Changed.\n\n## own\n\n- Changed.\n\n## shared\n\n- Changed.\n\n## converged in publisher\n\n- Publisher change.\n\n## own in publisher\n\n- Publisher change.\n"
    );
  });

  it("keeps successful skill summaries when another skill's summary times out", async () => {
    const root = makeTempDir("skill-summary-partial");
    const before = path.join(root, "before");
    const after = path.join(root, "after");
    snapshot(before, []);
    snapshot(after, ["fast", "slow"]);
    const runtime = createTestRuntime({ cwd: root, onStdout() {} });

    runtime.execAsync = async (_command, args, options) =>
      options?.stdin?.includes("skill slow.") && options.timeoutSeconds !== undefined
        ? { exitCode: 1, stderr: "", stdout: "", timedOut: true }
        : respond(args, "- Added fast guidance.");

    await summarizeSkillChanges({ after, before, collections: new Map([["", root]]), runtime });
    expect(read(after, "SKILL_UPDATE_SUMMARY.md")).toBe(
      "# Skill update summary\n\n## fast\n\n- Added fast guidance.\n\n## slow\n\nSummary unavailable: Codex timed out\n"
    );
  });

  it("removes a partial summary after Codex fails and keeps the updated guidance", async () => {
    const root = makeTempDir("skill-summary-failure");
    const before = path.join(root, "before");
    const after = path.join(root, "after");
    snapshot(before, []);
    snapshot(after, ["alpha"]);
    let stdout = "";

    const runtime = createTestRuntime({
      cwd: root,
      onStdout(message) {
        stdout += message;
      }
    });

    write(after, "SKILL_UPDATE_SUMMARY.md", "Previous summary.\n");
    let partial = "";
    runtime.execAsync = async (_command, args = []) => {
      const output = args[args.indexOf("--output-last-message") + 1];
      ok(output);
      partial = output;
      writeFileSync(output, "Partial output");

      return { exitCode: 1, stderr: "Unavailable", stdout: "" };
    };

    await summarizeSkillChanges({ after, before, collections: new Map([["", root]]), runtime });
    expect(stdout).toContain("Skill update summary unavailable: Unavailable");
    expect(existsSync(partial)).toBeFalsy();
    expect(existsSync(path.join(after, "SKILL_UPDATE_SUMMARY.md"))).toBeFalsy();
    expect(read(after, "skills/imported/alpha/SKILL.md")).toBe("Guidance for alpha.");
  });

  it("skips Codex when no skill content changed", async () => {
    const root = makeTempDir("skill-summary-unchanged");
    const before = path.join(root, "before");
    const after = path.join(root, "after");
    snapshot(before, ["alpha"]);
    snapshot(after, ["alpha"]);
    const runtime = createTestRuntime({ cwd: root, onStdout() {} });
    const previous = readdirSync(after).toSorted();
    const exec = vi.fn<typeof runtime.execAsync>();
    runtime.execAsync = exec;
    await summarizeSkillChanges({ after, before, collections: new Map([["", root]]), runtime });
    expect(exec).not.toHaveBeenCalled();
    expect(readdirSync(after).toSorted()).toStrictEqual(previous);
  });
});
