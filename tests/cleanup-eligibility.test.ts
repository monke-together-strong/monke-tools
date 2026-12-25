import { ok } from "node:assert/strict";
import { existsSync, renameSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  collectCleanupEvidence,
  createCleanupEvidenceCache,
  decideCleanupEligibility,
  prefetchRevalidation,
  revalidateCleanupEvidence
} from "../src/cleanup-eligibility.ts";
import type { CleanupEvidence, CleanupRepositoryEvidence } from "../src/cleanup-eligibility.ts";
import { decideSessionCleanupEligibility } from "../src/session-cleanup-eligibility.ts";
import type { SessionCleanupEvidence } from "../src/session-cleanup-eligibility.ts";
import {
  createSessionCleanupReport,
  formatSessionCleanupReport
} from "../src/session-cleanup-report.ts";
import { shellQuote } from "../src/shell-quote.ts";
import type { Runtime } from "../src/types.ts";
import { preflightWorktreeRemoval } from "../src/worktree-safety.ts";
import { ageWorktree, createRepo, git, makeTempDir, write } from "./helpers.ts";
import { assertReadOnlyGit, createTestRuntime } from "./runtime-fixture.ts";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const BRANCH = "feature/finished";
const REPOSITORY = "owner/repo";

function mergedPr() {
  return {
    base: { ref: "develop", repo: { full_name: REPOSITORY } },
    head: { ref: BRANCH, repo: { full_name: REPOSITORY }, sha: HEAD },
    html_url: "https://github.com/owner/repo/pull/1",
    merged_at: "2026-09-06T00:00:00Z",
    number: 1,
    state: "closed" as const
  };
}

function evidence(patch: Partial<CleanupEvidence> = {}): CleanupEvidence {
  return {
    ancestorOfDefault: null,
    branch: BRANCH,
    candidate: { sourceRoot: "/source", worktreePath: "/worktrees/session-name" },
    head: HEAD,
    localBlock: null,
    repository: {
      defaultBranch: "develop",
      defaultHead: OTHER_HEAD,
      name: REPOSITORY,
      pullRequests: [mergedPr()]
    },
    worktreeAgeMs: 2 * ONE_DAY_MS,
    ...patch
  };
}

describe("cleanup committed-work policy", () => {
  it.each(["develop", "release"])("rejects a closed unmerged PR into %s", (ref) => {
    const pr = mergedPr();
    const snapshot = withPrs([{ ...pr, base: { ...pr.base, ref }, merged_at: null }]);
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "closed-unmerged-pr",
      eligible: false
    });
  });

  it("requires default ancestry when the branch moved after merge", () => {
    const snapshot = evidence({ ancestorOfDefault: false, head: OTHER_HEAD });
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "head-mismatch",
      eligible: false
    });
    snapshot.ancestorOfDefault = true;
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "unchanged-branch",
      eligible: true
    });
  });

  it("finds a young checkout's exact merged head between two stale PRs", () => {
    const exact = mergedPr();
    const stale = { ...exact, head: { ...exact.head, sha: OTHER_HEAD }, number: 2 };
    const snapshot = withPrs([stale, exact, { ...stale, number: 3 }]);
    snapshot.ancestorOfDefault = true;
    snapshot.worktreeAgeMs = 0;
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "exact-merged-pr",
      eligible: true
    });
  });

  it.each([
    { label: "the same head", sha: HEAD },
    { label: "a different head", sha: OTHER_HEAD }
  ])(
    "lets a new open PR on a reused branch block an older exact merged match with $label",
    ({ sha }) => {
      const merged = mergedPr();

      const snapshot = withPrs([
        merged,
        { ...merged, head: { ...merged.head, sha }, merged_at: null, number: 2, state: "open" }
      ]);

      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "open-pr",
        eligible: false
      });
    }
  );

  it("keeps ambiguous exact merged matches unknown", () => {
    const snapshot = withPrs([mergedPr(), { ...mergedPr(), number: 2 }]);
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "ambiguous-pr",
      eligible: false,
      status: "unknown"
    });
  });

  it("ignores foreign heads and non-default bases when checking for a merged PR", () => {
    const pr = mergedPr();

    const snapshot = withPrs([
      { ...pr, head: { ...pr.head, repo: { full_name: "fork/repo" } } },
      { ...pr, base: { ...pr.base, ref: "release" }, number: 2 }
    ]);

    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "ancestry-unavailable",
      eligible: false
    });
  });

  it.each([
    { age: ONE_DAY_MS - 1, code: "recent-worktree", status: "ineligible" },
    { age: null, code: "recent-worktree", status: "unknown" },
    { age: undefined, code: "recent-worktree", status: "unknown" },
    { age: ONE_DAY_MS, code: "unchanged-branch", status: "eligible" }
  ] as const)(
    "classifies ancestry-only proof with worktree age $age as $code",
    ({ age, code, status }) => {
      const snapshot = withPrs([]);
      snapshot.ancestorOfDefault = true;

      if (age === undefined) {
        delete snapshot.worktreeAgeMs;
      } else {
        snapshot.worktreeAgeMs = age;
      }

      expect(decideCleanupEligibility(snapshot)).toMatchObject({ code, status });
    }
  );

  it("never lets ancestry proof override a dirty worktree", () => {
    const snapshot = withPrs([]);
    snapshot.ancestorOfDefault = true;
    snapshot.localBlock = {
      code: "dirty-worktree",
      eligible: false,
      evidence: ["?? new.txt"],
      status: "ineligible"
    };
    expect(decideCleanupEligibility(snapshot).code).toBe("dirty-worktree");
  });

  it.each([
    { age: ONE_DAY_MS - 1, code: "recent-worktree", status: "ineligible" },
    { age: null, code: "recent-worktree", status: "unknown" },
    { age: ONE_DAY_MS, code: "merged-pr-head", status: "eligible" }
  ] as const)(
    "makes an exact HEAD merged under another branch wait for age $age",
    ({ age, code, status }) => {
      const snapshot = withPrs([]);
      snapshot.ancestorOfDefault = false;
      snapshot.worktreeAgeMs = age;
      snapshot.commitPullRequests = [
        {
          ancestorOfDefault: true,
          pullRequest: {
            ...mergedPr(),
            head: { ...mergedPr().head, ref: "renamed" },
            merge_commit_sha: OTHER_HEAD
          }
        }
      ];
      expect(decideCleanupEligibility(snapshot)).toMatchObject({ code, status });
    }
  );
});

describe("cleanup evidence from real Git worktrees", () => {
  it("proves a squash-merged PR head that default history does not contain", async () => {
    const fixture = createFixture();
    const { sourceRoot, worktreePath } = fixture.candidate;
    write(worktreePath, "feature.txt", "feature work\n");
    git(worktreePath, ["add", "."]);
    git(worktreePath, ["commit", "-m", "feature"]);
    fixture.pr.head.sha = git(worktreePath, ["rev-parse", "HEAD"]);
    write(sourceRoot, "base.txt", "base work\n");
    git(sourceRoot, ["add", "."]);
    git(sourceRoot, ["commit", "-m", "base advanced"]);
    git(sourceRoot, ["merge", "--squash", BRANCH]);
    git(sourceRoot, ["commit", "-m", "squashed feature"]);
    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    expect(snapshot).toMatchObject({
      ancestorOfDefault: false,
      branch: BRANCH,
      committedWorkAttempted: true,
      repository: { defaultBranch: "develop" }
    });
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "exact-merged-pr",
      eligible: true
    });
  });

  it.each([
    { code: "merged-pr-head", eligible: true, kind: "identical", status: "eligible" },
    { code: "no-merged-pr", eligible: false, kind: "changed", status: "ineligible" },
    { code: "ancestry-unavailable", eligible: false, kind: "missing", status: "unknown" },
    { code: "ancestry-unavailable", eligible: false, kind: "shallow", status: "unknown" }
  ])(
    "checks the complete merge tree after a history rewrite: $kind",
    async ({ kind, ...expected }) => {
      const fixture = createCommitPrFixture();
      const { sourceRoot, worktreePath } = fixture.candidate;
      // The landed tree includes unrelated work absent from the PR head.
      write(sourceRoot, "unrelated.txt", "other landed work\n");
      git(sourceRoot, ["add", "."]);
      git(sourceRoot, ["commit", "--amend", "-m", "original merge"]);
      const originalMerge = git(sourceRoot, ["rev-parse", "HEAD"]);
      fixture.commitPr.merge_commit_sha = originalMerge;

      if (kind === "changed") {
        write(sourceRoot, "feature.txt", "different implementation\n");
        git(sourceRoot, ["add", "."]);
      }

      git(sourceRoot, ["commit", "--amend", "-m", "rewritten merge"]);
      const rewrittenMerge = git(sourceRoot, ["rev-parse", "HEAD"]);
      expect(rewrittenMerge).not.toBe(originalMerge);
      expect(git(sourceRoot, ["rev-parse", "HEAD^{tree}"])).not.toBe(
        git(worktreePath, ["rev-parse", "HEAD^{tree}"])
      );

      if (kind === "missing") {
        fixture.commitPr.merge_commit_sha = OTHER_HEAD;
      }

      if (kind === "shallow") {
        write(sourceRoot, ".git/shallow", `${rewrittenMerge}\n`);
      }

      const snapshot = await collectCleanupEvidence(fixture.runtime, {
        ...fixture.candidate,
        sessionBranch: BRANCH
      });

      expect(snapshot.commitPullRequests?.[0]?.ancestorOfDefault).toBe(
        expected.status === "unknown" ? null : false
      );
      const result = decideCleanupEligibility(snapshot);
      expect(result).toMatchObject(expected);
      expect(
        result.evidence.includes(
          `complete merge tree ${git(sourceRoot, ["rev-parse", "HEAD^{tree}"])} matches the tree of commit ${rewrittenMerge} reachable from verified default HEAD ${rewrittenMerge}`
        )
      ).toBe(kind === "identical");
    },
    15_000
  );

  it("finds an exact squash-merged HEAD on another branch, including later API pages", async () => {
    const fixture = createCommitPrFixture();
    const cache = createCleanupEvidenceCache();
    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache);
    expect(snapshot.ancestorOfDefault).toBe(false);
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "merged-pr-head",
      eligible: true
    });
    expect(decideCleanupEligibility(snapshot).evidence).toContain(
      `merge commit ${fixture.commitPr.merge_commit_sha} is an ancestor of verified default HEAD ${snapshot.repository?.defaultHead}`
    );
    await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache);
    expect(fixture.requests).toStrictEqual([
      expect.arrayContaining([
        `repos/${REPOSITORY}/commits/${fixture.commitPr.head.sha}/pulls?per_page=100`,
        "--paginate",
        "--slurp"
      ])
    ]);
    write(fixture.candidate.worktreePath, "uncommitted.txt", "new work\n");
    expect(
      decideCleanupEligibility(
        await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache)
      ).code
    ).toBe("dirty-worktree");
  });

  it("ignores commit-associated PRs without a verified merge to this repository's default", async () => {
    const fixture = createCommitPrFixture();
    const pr = fixture.commitPr;
    const other = { full_name: "another/repo" };

    const invalid = [
      { ...pr, head: { ...pr.head, repo: other } },
      { ...pr, base: { ...pr.base, ref: "release" } },
      { ...pr, base: { ...pr.base, repo: other } },
      { ...pr, merged_at: null },
      { ...pr, state: "open" },
      { ...pr, merge_commit_sha: null }
    ].map((entry, index) => ({ ...entry, number: index + 1 }));

    const original = fixture.runtime.execAsync;
    fixture.runtime.execAsync = async (command, args, options) =>
      args?.[1]?.includes("/commits/")
        ? { exitCode: 0, stderr: "", stdout: JSON.stringify([invalid]) }
        : await original(command, args, options);

    expect(
      decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
    ).toMatchObject({ code: "no-merged-pr", eligible: false, status: "ineligible" });
  });

  it.each(["intermediate", "rewritten"])(
    "does not accept %s commit-associated PR evidence",
    async (kind) => {
      const fixture = createCommitPrFixture();
      const { sourceRoot } = fixture.candidate;
      write(sourceRoot, "feature.txt", "superseded feature\n");

      if (kind === "intermediate") {
        fixture.commitPr.head.sha = OTHER_HEAD;
        git(sourceRoot, ["commit", "-am", "superseded feature"]);
        fixture.commitPr.merge_commit_sha = git(sourceRoot, ["rev-parse", "HEAD"]);
      } else {
        git(sourceRoot, ["commit", "--amend", "-am", "different merge tree"]);
      }

      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "no-merged-pr",
        eligible: false,
        status: "ineligible"
      });
    }
  );

  it("accepts an older checkout of the same merged PR, but rejects a post-merge commit", async () => {
    const fixture = createCommitPrFixture();
    const { sourceRoot, worktreePath } = fixture.candidate;
    const oldHead = git(worktreePath, ["rev-parse", "HEAD"]);
    write(worktreePath, "revision.txt", "final PR revision\n");
    git(worktreePath, ["add", "."]);
    git(worktreePath, ["commit", "-m", "review revision"]);
    fixture.commitPr.head = {
      ...fixture.commitPr.head,
      ref: BRANCH,
      sha: git(worktreePath, ["rev-parse", "HEAD"])
    };
    write(sourceRoot, "revision.txt", "final PR revision\n");
    git(sourceRoot, ["add", "."]);
    git(sourceRoot, ["commit", "-m", "land final revision"]);
    fixture.commitPr.merge_commit_sha = git(sourceRoot, ["rev-parse", "HEAD"]);
    git(worktreePath, ["reset", "--hard", oldHead]);
    expect(
      decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
    ).toMatchObject({ code: "merged-pr-ancestor", eligible: true });
    write(worktreePath, "unique.txt", "unmerged work\n");
    git(worktreePath, ["add", "."]);
    git(worktreePath, ["commit", "-m", "unique local work"]);
    expect(
      decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
        .eligible
    ).toBe(false);
  });

  it.each([
    "unavailable",
    "malformed",
    "ambiguous",
    "merge-ancestry-unavailable",
    "open-branch",
    "changed-head"
  ] as const)("fails closed on %s during commit PR lookup", async (kind) => {
    const fixture = createCommitPrFixture();
    const original = fixture.runtime.execAsync;
    fixture.runtime.execAsync = async (command, args, options) => {
      if (kind === "open-branch" && args?.[1]?.includes("/pulls?state=")) {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify([
            [
              {
                ...fixture.commitPr,
                head: { ...fixture.commitPr.head, ref: BRANCH },
                merged_at: null,
                state: "open"
              }
            ]
          ])
        };
      }

      if (args?.[1]?.includes("/commits/")) {
        if (kind === "unavailable") {
          throw new Error("offline");
        }

        if (kind === "malformed") {
          return { exitCode: 0, stderr: "", stdout: "[[{}]]" };
        }

        if (kind === "ambiguous") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify([[fixture.commitPr, { ...fixture.commitPr, number: 2 }]])
          };
        }

        if (kind === "merge-ancestry-unavailable") {
          fixture.commitPr.merge_commit_sha = OTHER_HEAD;
        }

        if (kind === "changed-head") {
          write(fixture.candidate.worktreePath, "after.txt", "after lookup\n");
          git(fixture.candidate.worktreePath, ["add", "."]);
          git(fixture.candidate.worktreePath, ["commit", "-m", "changed during lookup"]);
        }
      }

      return await original(command, args, options);
    };

    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);

    const codes = {
      ambiguous: "ambiguous-pr",
      "changed-head": "changed-during-inspection",
      malformed: "commit-pr-unavailable",
      "merge-ancestry-unavailable": "ancestry-unavailable",
      "open-branch": "open-pr",
      unavailable: "commit-pr-unavailable"
    };

    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: codes[kind],
      eligible: false
    });
  });

  it.each([1, 3])(
    "matches the complete change of %s rebased commits without relying on PR HEAD equality",
    async (commits) => {
      const fixture = createCommitPrFixture(commits);
      fixture.commitPr.head.sha = OTHER_HEAD;
      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "matching-merged-diff",
        eligible: true
      });
      const diff = snapshot.commitPullRequests?.[0]?.matchingDiff;
      ok(
        diff !== undefined && diff !== null && diff !== false,
        "Expected a matching complete diff"
      );
      expect(diff.changeHash).toMatch(/^[\da-f]{64}$/u);
      snapshot.worktreeAgeMs = ONE_DAY_MS - 1;
      expect(decideCleanupEligibility(snapshot).code).toBe("recent-worktree");
      snapshot.worktreeAgeMs = null;
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "recent-worktree",
        status: "unknown"
      });
      snapshot.worktreeAgeMs = ONE_DAY_MS;
      snapshot.localBlock = {
        code: "dirty-worktree",
        eligible: false,
        evidence: ["?? new.txt"],
        status: "ineligible"
      };
      expect(decideCleanupEligibility(snapshot).code).toBe("dirty-worktree");
    }
  );

  it.each(["missing-object", "ambiguous"] as const)(
    "still rejects %s with complete-change proof",
    async (kind) => {
      const fixture = createCommitPrFixture();
      fixture.commitPr.head.sha = OTHER_HEAD;
      const original = fixture.runtime.execAsync;
      fixture.runtime.execAsync = async (command, args, options) => {
        if (args?.[1]?.includes("/commits/")) {
          if (kind === "missing-object") {
            fixture.commitPr.merge_commit_sha = OTHER_HEAD;
          }

          if (kind === "ambiguous") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify([[fixture.commitPr, { ...fixture.commitPr, number: 2 }]])
            };
          }
        }

        if (kind === "missing-object" && args?.[1]?.includes("/compare/")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              behind_by: 0,
              merge_base_commit: { sha: OTHER_HEAD },
              status: "ahead"
            })
          };
        }

        return await original(command, args, options);
      };

      const codes = {
        ambiguous: "ambiguous-pr",
        "missing-object": "diff-unavailable"
      };

      expect(
        decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
      ).toMatchObject({ code: codes[kind], eligible: false });
    }
  );

  it("verifies a missing local merge commit through remote comparison without fetching", async () => {
    const fixture = createCommitPrFixture();
    fixture.commitPr.merge_commit_sha = OTHER_HEAD;
    const defaultHead = git(fixture.candidate.sourceRoot, ["rev-parse", "HEAD"]);
    const original = fixture.runtime.execAsync;
    fixture.runtime.execAsync = async (command, args, options) => {
      if (args?.[1] === `repos/${REPOSITORY}/compare/${OTHER_HEAD}...${defaultHead}`) {
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            behind_by: 0,
            merge_base_commit: { sha: OTHER_HEAD },
            status: "ahead"
          })
        };
      }

      return await original(command, args, options);
    };

    expect(
      decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
        .code
    ).toBe("merged-pr-head");
  });

  it.each([404, 422])(
    "keeps a commit GitHub has never seen as a settled skip (HTTP %s)",
    async (status) => {
      const fixture = createCommitPrFixture();
      const original = fixture.runtime.execAsync;
      fixture.runtime.execAsync = async (command, args, options) => {
        if (args?.[1]?.includes("/commits/")) {
          const stderr =
            status === 404
              ? "gh: Not Found (HTTP 404)"
              : `gh: No commit found for SHA: ${fixture.commitPr.head.sha} (HTTP 422)`;

          // Exercise the real command adapter: without allowFailure it throws before HTTP classification.
          return await fixture.baseRuntime.execAsync(
            "bun",
            ["-e", `process.stderr.write(${JSON.stringify(stderr)}); process.exit(1);`],
            options
          );
        }

        return await original(command, args, options);
      };

      expect(
        decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
      ).toMatchObject({ code: "no-merged-pr", status: "ineligible" });
    }
  );

  it("treats an unrelated HTTP 422 as an unavailable provider check", async () => {
    const fixture = createCommitPrFixture();
    const original = fixture.runtime.execAsync;
    fixture.runtime.execAsync = async (command, args, options) => {
      if (args?.[1]?.includes("/commits/")) {
        return { exitCode: 1, stderr: "gh: Validation Failed (HTTP 422)", stdout: "" };
      }

      return await original(command, args, options);
    };

    expect(
      decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
    ).toMatchObject({ code: "commit-pr-unavailable", status: "unknown" });
  });

  it("proves an unchanged branch against the current default without a PR", async () => {
    const fixture = createFixture();
    fixture.pr.head.ref = "another-branch";
    const { candidate } = fixture;
    const snapshot = await collectCleanupEvidence(fixture.runtime, candidate);
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "unchanged-branch",
      eligible: true
    });
    write(candidate.worktreePath, "unique.txt", "new work\n");
    git(candidate.worktreePath, ["add", "."]);
    git(candidate.worktreePath, ["commit", "-m", "unique"]);
    const unique = await collectCleanupEvidence(fixture.runtime, candidate);
    // Never pushed: no remote compare is possible, and none is needed.
    expect(decideCleanupEligibility(unique)).toMatchObject({
      code: "no-merged-pr",
      eligible: false,
      status: "ineligible"
    });
  });

  it.each([
    { code: "unchanged-branch", comparison: "ahead", status: "eligible" },
    { code: "no-merged-pr", comparison: "behind", status: "ineligible" },
    { code: "ancestry-unavailable", comparison: "unavailable", status: "unknown" },
    { code: "no-merged-pr", comparison: "not-found", status: "ineligible" }
  ])(
    "handles a missing local default commit with comparison=$comparison",
    async ({ code, comparison, status }) => {
      const fixture = createFixture();
      fixture.pr.head.ref = "another-branch";
      const comparisonEndpoint = `repos/${REPOSITORY}/compare/${fixture.pr.head.sha}...${OTHER_HEAD}`;
      let requestedComparison = false;
      const original = fixture.runtime.execAsync;
      fixture.runtime.execAsync = async (command, args, options) => {
        const endpoint = args?.[1] ?? "";

        if (endpoint.includes("/git/ref/heads/")) {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ object: { sha: OTHER_HEAD } })
          };
        }

        if (endpoint === comparisonEndpoint) {
          requestedComparison = true;

          if (comparison === "unavailable") {
            throw new Error("comparison unavailable");
          }

          if (comparison === "not-found") {
            return { exitCode: 1, stderr: "gh: Not Found (HTTP 404)", stdout: "" };
          }

          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              behind_by: comparison === "behind" ? 1 : 0,
              merge_base_commit: { sha: fixture.pr.head.sha },
              status: comparison
            })
          };
        }

        return await original(command, args, options);
      };

      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);

      expect(requestedComparison).toBe(true);
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code,
        eligible: status === "eligible",
        status
      });
    }
  );

  it.each(["staged", "unstaged", "untracked"] as const)("rejects %s changes", async (kind) => {
    const fixture = createFixture();
    write(
      fixture.candidate.worktreePath,
      kind === "untracked" ? "new.txt" : "tracked.txt",
      "edited\n"
    );

    if (kind === "staged") {
      git(fixture.candidate.worktreePath, ["add", "."]);
    }

    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    expect(snapshot.committedWorkAttempted).toBe(false);
    expect(decideCleanupEligibility(snapshot)).toMatchObject({
      code: "dirty-worktree",
      eligible: false,
      evidence: [
        kind === "untracked"
          ? "?? new.txt"
          : kind === "staged"
            ? "M  tracked.txt"
            : " M tracked.txt"
      ]
    });
  });

  it("lists at most five paths in dirty evidence and counts the rest", async () => {
    const fixture = createFixture();

    for (const index of [1, 2, 3, 4, 5, 6, 7]) {
      write(fixture.candidate.worktreePath, `new-${index}.txt`, "edited\n");
    }

    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    const { evidence: details } = decideCleanupEligibility(snapshot);
    expect(details).toStrictEqual([
      "?? new-1.txt",
      "?? new-2.txt",
      "?? new-3.txt",
      "?? new-4.txt",
      "?? new-5.txt",
      "and 2 more"
    ]);
  });

  it("detects dirty submodules even when repository config hides them", async () => {
    const fixture = createFixture();
    const { sourceRoot, worktreePath } = fixture.candidate;

    const dependency = createRepo(path.join(fixture.sandbox, "dependency"), {
      "sub.txt": "original\n"
    });

    git(worktreePath, ["-c", "protocol.file.allow=always", "submodule", "add", dependency, "dep"]);
    git(worktreePath, ["commit", "-am", "add submodule"]);
    git(sourceRoot, ["config", "submodule.dep.ignore", "all"]);
    write(worktreePath, "dep/sub.txt", "uncommitted\n");
    fixture.pr.head.sha = git(worktreePath, ["rev-parse", "HEAD"]);
    expect(git(worktreePath, ["status", "--porcelain"])).toBe("");
    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    expect(decideCleanupEligibility(snapshot).code).toBe("dirty-worktree");
  });

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "does not trust hidden index entries: %s",
    async (flag) => {
      const fixture = createFixture();
      git(fixture.candidate.worktreePath, ["update-index", flag, "tracked.txt"]);
      write(fixture.candidate.worktreePath, "tracked.txt", "concealed edit\n");
      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "hidden-index-entries",
        eligible: false
      });
    }
  );

  it.each(["--assume-unchanged", "--skip-worktree"])(
    "rejects concealed submodule edits across all cleanup checks: %s",
    async (flag) => {
      const fixture = createFixture();
      const { worktreePath } = fixture.candidate;

      const dependency = createRepo(path.join(fixture.sandbox, "dependency"), {
        "sub.txt": "original\n"
      });

      git(worktreePath, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        dependency,
        "dep"
      ]);
      git(worktreePath, ["commit", "-am", "add submodule"]);
      fixture.pr.head.sha = git(worktreePath, ["rev-parse", "HEAD"]);
      git(path.join(worktreePath, "dep"), ["update-index", flag, "sub.txt"]);
      write(worktreePath, "dep/sub.txt", "concealed edit\n");
      expect(git(worktreePath, ["status", "--porcelain", "--ignore-submodules=none"])).toBe("");
      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "hidden-index-entries",
        eligible: false
      });
      expect(() =>
        preflightWorktreeRemoval(fixture.baseRuntime, fixture.candidate.sourceRoot, worktreePath, {
          force: false
        })
      ).toThrow(/hidden index entries/u);
    }
  );

  it.each(["during lookup", "between cached calls"])(
    "revalidates repository identity %s",
    async (when) => {
      const fixture = createFixture();
      const cache = createCleanupEvidenceCache();

      const replaceRemote = () =>
        git(fixture.candidate.sourceRoot, [
          "remote",
          "set-url",
          "origin",
          "git@github.com:different/repo.git"
        ]);

      const initial = await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache);
      expect(decideCleanupEligibility(initial).eligible).toBe(true);

      if (when === "between cached calls") {
        replaceRemote();
      } else {
        cache.repositories.clear();
        cache.commitPullRequests.clear();
        const original = fixture.runtime.execAsync;
        fixture.runtime.execAsync = async (command, ...rest) => {
          if (command === "gh") {
            replaceRemote();
          }

          return await original(command, ...rest);
        };
      }

      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache);
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code:
          when === "during lookup"
            ? "repository-changed-during-inspection"
            : "repository-unavailable",
        eligible: false
      });
    }
  );

  it.each([
    ["source", "source-checkout"],
    ["detached", "detached-head"],
    ["locked", "identity-unverified"],
    ["missing", "missing-worktree"],
    ["wrong-source", "identity-unverified"]
  ])("excludes a %s target as %s", async (kind, code) => {
    const fixture = createFixture();
    const candidate = { ...fixture.candidate };

    if (kind === "source") {
      candidate.worktreePath = candidate.sourceRoot;
    }

    if (kind === "detached") {
      git(candidate.worktreePath, ["checkout", "--detach"]);
    }

    if (kind === "locked") {
      git(candidate.sourceRoot, ["worktree", "lock", candidate.worktreePath]);
    }

    if (kind === "missing") {
      candidate.worktreePath = path.join(fixture.sandbox, "missing");
    }

    if (kind === "wrong-source") {
      candidate.sourceRoot = createRepo(path.join(fixture.sandbox, "other"), { a: "a" });
    }

    expect(
      decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, candidate))
    ).toMatchObject({ code, eligible: false });
  });

  it("does not run the filters of a repository that replaced the registered checkout", async () => {
    const fixture = createFixture();
    const { worktreePath } = fixture.candidate;
    const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    expect(snapshot.localBlock).toBeNull();

    renameSync(worktreePath, `${worktreePath}-moved`);
    const filterLog = path.join(fixture.sandbox, "filter.log");
    createRepo(worktreePath, { ".gitattributes": "*.txt filter=log\n", "file.txt": "before\n" });
    git(worktreePath, ["config", "filter.log.clean", `echo ran >> ${shellQuote(filterLog)}; cat`]);
    write(worktreePath, "file.txt", "after!\n");

    const collected = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    expect(collected.localBlock?.code).toBe("identity-unverified");
    const prefetched = await prefetchRevalidation(fixture.runtime, snapshot);
    expect(revalidateCleanupEvidence(prefetched, snapshot)).not.toBeNull();
    expect(existsSync(filterLog)).toBe(false);

    // Status in that repository does run the filter.
    git(worktreePath, ["status"]);
    expect(existsSync(filterLog)).toBe(true);
  });

  it("rejects grafted history before a read that can run filters", async () => {
    const fixture = createFixture();
    const { sourceRoot, worktreePath } = fixture.candidate;
    const filterLog = path.join(fixture.sandbox, "filter.log");
    write(sourceRoot, ".git/info/attributes", "*.txt filter=log\n");
    write(sourceRoot, ".git/info/grafts", "");
    git(sourceRoot, ["config", "filter.log.clean", `echo ran >> ${shellQuote(filterLog)}; cat`]);
    write(worktreePath, "tracked.txt", "modified\n");

    const collected = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
    expect(collected.localBlock?.code).toBe("local-evidence-unavailable");
    expect(existsSync(filterLog)).toBe(false);
    git(worktreePath, ["status"]);
    expect(existsSync(filterLog)).toBe(true);
  });

  it.each(["offline", "malformed"])(
    "classifies %s provider evidence as unknown",
    async (failure) => {
      const fixture = createFixture();
      const original = fixture.runtime.execAsync;
      fixture.runtime.execAsync = async (command, args, options) => {
        if (command === "git") {
          return await original(command, args, options);
        }

        if (failure === "offline") {
          throw new Error("offline");
        }

        return { exitCode: 0, stderr: "", stdout: "{}" };
      };

      expect(
        decideCleanupEligibility(await collectCleanupEvidence(fixture.runtime, fixture.candidate))
      ).toMatchObject({ code: "repository-unavailable", eligible: false, status: "unknown" });
    }
  );

  it.each(
    [
      {
        command: "gh auth status --hostname github.com",
        exitCode: 4,
        expected: "authentication",
        label: "login required",
        stderr: "To get started with GitHub CLI, please run: gh auth login"
      },
      {
        command: "gh auth status --hostname github.com",
        exitCode: 1,
        expected: "authentication",
        label: "invalid credentials",
        stderr: "gh: Bad credentials (HTTP 401)"
      },
      {
        command: "gh auth status --hostname github.com",
        exitCode: 1,
        expected: "authentication",
        label: "locked keyring",
        stderr: "error reading authentication token: keyring is locked"
      },
      {
        command: "gh api --hostname github.com repos/owner/repo",
        exitCode: 1,
        expected: "HTTP 403",
        label: "HTTP forbidden",
        stderr: "gh: Resource not accessible by integration (HTTP 403)"
      },
      {
        command: "gh api --hostname github.com repos/owner/repo",
        exitCode: 1,
        expected: "HTTP 404",
        label: "HTTP not found",
        stderr: "gh: Not Found (HTTP 404)"
      },
      {
        command: "gh api --hostname github.com repos/owner/repo",
        exitCode: 1,
        expected: "HTTP 503",
        label: "HTTP server error",
        stderr: "gh: Server Error (HTTP 503)"
      },
      {
        command: "gh api --hostname github.com repos/owner/repo",
        exitCode: -1,
        expected: "timed out",
        label: "process timeout",
        stderr: "",
        timedOut: true
      },
      {
        command: "gh api --hostname github.com repos/owner/repo",
        exitCode: 1,
        expected: "timed out",
        label: "network timeout",
        stderr: "net/http: TLS handshake timeout"
      },
      {
        command: "gh api --hostname github.com repos/owner/repo",
        exitCode: 1,
        expected: "GitHub evidence unavailable",
        label: "unknown failure",
        stderr: "unexpected provider failure"
      }
    ].flatMap((failure) =>
      // Failure classification is independent of local state; one failure covers every dirty state.
      (failure.label === "login required" ? ["none", "before", "during"] : ["none"]).map(
        (dirty) => ({ ...failure, dirty })
      )
    )
  )(
    "retains a sanitized $label diagnostic in cleanup reports and cached evidence, dirty=$dirty",
    async (failure) => {
      const fixture = createFixture();
      const candidate = { ...fixture.candidate, sessionBranch: BRANCH };

      if (failure.dirty === "before") {
        write(fixture.candidate.worktreePath, "notes.md", "untracked notes\n");
      }

      const secret = "synthetic-credential-must-not-appear";
      let calls = 0;
      const original = fixture.runtime.execAsync;
      fixture.runtime.execAsync = async (command, args, options) => {
        if (command === "git") {
          return await original(command, args, options);
        }

        calls += 1;

        if (failure.dirty === "during") {
          write(candidate.worktreePath, "notes.md", "arrived during lookup\n");
        }

        return {
          ...failure,
          stderr: `${failure.stderr}\nAuthorization: Bearer ${secret}`,
          stdout: secret
        };
      };

      const cache = createCleanupEvidenceCache();
      const snapshot = await collectCleanupEvidence(fixture.runtime, candidate, cache);
      const cached = await collectCleanupEvidence(fixture.runtime, candidate, cache);
      expect(calls).toBe(1);
      const decision = decideCleanupEligibility(snapshot);
      expect(decision).toMatchObject({
        code: failure.dirty === "none" ? "repository-unavailable" : "dirty-worktree",
        eligible: false,
        status: failure.dirty === "none" ? "unknown" : "ineligible"
      });
      expect(decideCleanupEligibility(cached)).toStrictEqual(decision);

      for (const invalidated of [false, true]) {
        const sessionEvidence: SessionCleanupEvidence = {
          blockers: invalidated ? ["member-changed-during-inspection"] : [],
          filePath: "/fixture/session.yml",
          members: [{ ...candidate, evidence: snapshot, mode: "live" }],
          problems: invalidated
            ? [
                {
                  code: "member-changed-during-inspection",
                  message: "Member changed while a sibling was inspected",
                  worktreePath: candidate.worktreePath
                }
              ]
            : [],
          rootSourceRoot: candidate.sourceRoot,
          session: BRANCH
        };

        const report = createSessionCleanupReport({
          decision: decideSessionCleanupEligibility(sessionEvidence),
          snapshot: sessionEvidence
        });

        expect(report.eligibility.eligible).toBe(false);
        expect(report.members[0]?.checks.committedWork.status).toBe("unknown");

        for (const output of [JSON.stringify(report), formatSessionCleanupReport(report)]) {
          expect(output).toContain(failure.expected);
          expect(output).toContain(failure.command);
          expect(output).not.toContain(secret);
          expect(output).not.toContain("Authorization:");
        }
      }

      expect(JSON.stringify(snapshot)).not.toContain(secret);
    }
  );

  it.each([
    {
      expected: "owner/repo is now owner/new-name",
      label: "a renamed repository",
      origin: `git@github.com:${REPOSITORY}.git`
    },
    {
      expected: "not a plain github.com HTTPS or SSH URL",
      label: "an SSH host alias",
      origin: `git@work-github:${REPOSITORY}.git`
    },
    {
      expected: "not a plain github.com HTTPS or SSH URL",
      label: "a URL with credentials",
      origin: `https://user:synthetic-credential@github.com/${REPOSITORY}.git`
    }
  ])("explains why $label could not be verified", async ({ expected, origin }) => {
    const fixture = createFixture();
    const candidate = { ...fixture.candidate, sessionBranch: BRANCH };
    git(candidate.sourceRoot, ["remote", "set-url", "origin", origin]);
    // GitHub redirects a renamed repository's old path and answers with its new name.
    const { execAsync } = fixture.runtime;
    fixture.runtime.execAsync = async (command, args, options) =>
      command === "gh"
        ? {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({ default_branch: "develop", full_name: "owner/new-name" })
          }
        : await execAsync(command, args, options);

    const inspect = async () => {
      const memberEvidence = await collectCleanupEvidence(fixture.runtime, candidate);

      const snapshot: SessionCleanupEvidence = {
        blockers: [],
        filePath: "/fixture/session.yml",
        members: [{ ...candidate, evidence: memberEvidence, mode: "live" }],
        rootSourceRoot: candidate.sourceRoot,
        session: BRANCH
      };

      const decision = decideSessionCleanupEligibility(snapshot);

      return createSessionCleanupReport({ decision, snapshot });
    };

    const explained = (status: string, inspectionFailed: boolean) => ({
      eligibility: { eligible: false },
      inspectionFailed,
      members: [
        { checks: { committedWork: { details: [expect.stringContaining(expected)], status } } }
      ]
    });

    const clean = await inspect();
    expect(clean).toMatchObject(explained("unknown", true));

    write(candidate.worktreePath, "notes.md", "untracked notes\n");
    const dirty = await inspect();
    expect(dirty).toMatchObject(explained("not-checked", false));
    expect(JSON.stringify([clean, dirty])).not.toContain("synthetic-credential");
  });

  it.each(["/git/ref/heads/", "/pulls?"])(
    "retains authentication failures after repository metadata succeeds: %s",
    async (failedEndpoint) => {
      const fixture = createFixture();
      const original = fixture.runtime.execAsync;
      fixture.runtime.execAsync = async (command, args, options) =>
        args?.[1]?.includes(failedEndpoint)
          ? { exitCode: 4, stderr: "gh auth login", stdout: "" }
          : await original(command, args, options);
      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate);
      expect(snapshot.repositoryFailure).toMatchObject({ kind: "authentication" });
      expect(decideCleanupEligibility(snapshot)).toMatchObject({
        code: "repository-unavailable",
        eligible: false,
        evidence: [expect.stringContaining("gh auth status --hostname github.com")],
        status: "unknown"
      });
    }
  );

  it.each(["head", "dirty"])(
    "rechecks %s after provider lookup, even with a shared cache",
    async (change) => {
      const fixture = createFixture();
      const original = fixture.runtime.execAsync;
      let changed = false;
      fixture.runtime.execAsync = async (command, ...rest) => {
        const result = await original(command, ...rest);

        if (command === "gh" && !changed) {
          changed = true;
          write(fixture.candidate.worktreePath, "tracked.txt", "new work\n");

          if (change === "head") {
            git(fixture.candidate.worktreePath, ["commit", "-am", "new work"]);
          }
        }

        return result;
      };

      const cache = createCleanupEvidenceCache();
      const snapshot = await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache);
      expect(decideCleanupEligibility(snapshot).eligible).toBe(false);
      expect(
        decideCleanupEligibility(
          await collectCleanupEvidence(fixture.runtime, fixture.candidate, cache)
        ).eligible
      ).toBe(false);
    }
  );
});

function withPrs(pullRequests: CleanupRepositoryEvidence["pullRequests"]) {
  const snapshot = evidence();

  if (snapshot.repository) {
    snapshot.repository.pullRequests = pullRequests;
  }

  return snapshot;
}

function createCommitPrFixture(commits = 1) {
  const fixture = createFixture();
  const { sourceRoot, worktreePath } = fixture.candidate;
  write(worktreePath, "feature.txt", "work merged under a different branch\n");
  git(worktreePath, ["add", "."]);
  git(worktreePath, ["commit", "-m", "feature"]);

  for (let index = 1; index < commits; index += 1) {
    write(worktreePath, `part-${index}.txt`, `part ${index}\n`);
    git(worktreePath, ["add", "."]);
    git(worktreePath, ["commit", "-m", `part ${index}`]);
  }

  const head = git(worktreePath, ["rev-parse", "HEAD"]);
  git(sourceRoot, ["merge", "--squash", BRANCH]);
  git(sourceRoot, ["commit", "-m", "squashed feature"]);

  const commitPr: Omit<ReturnType<typeof mergedPr>, "state" | "merged_at"> & {
    merge_commit_sha: string | null;
    merged_at: string | null;
    state: "closed" | "open";
  } = {
    ...mergedPr(),
    head: { ref: "feature/merged-name", repo: { full_name: REPOSITORY }, sha: head },
    merge_commit_sha: git(sourceRoot, ["rev-parse", "HEAD"]),
    merged_at: "2026-09-06T00:00:00Z",
    state: "closed"
  };

  const requests: string[][] = [];
  const original = fixture.runtime.execAsync;
  fixture.runtime.execAsync = async (command, args, options) => {
    if (args?.[1]?.includes("/commits/")) {
      requests.push(args);

      return { exitCode: 0, stderr: "", stdout: JSON.stringify([[], [commitPr]]) };
    }

    if (args?.[1]?.includes("/pulls?state=")) {
      return { exitCode: 0, stderr: "", stdout: "[[]]" };
    }

    return await original(command, args, options);
  };

  return { ...fixture, commitPr, requests };
}

function createFixture() {
  const sandbox = makeTempDir("cleanup-eligibility-test", {
    parentDir: path.resolve("tmp"),
    realpath: false
  });

  const sourceRoot = createRepo(path.join(sandbox, "source"), { "tracked.txt": "original\n" });
  const worktreePath = path.join(sandbox, "session-with-a-different-name");
  git(sourceRoot, ["remote", "add", "origin", `git@github.com:${REPOSITORY}.git`]);
  git(sourceRoot, ["worktree", "add", "-b", BRANCH, worktreePath]);
  ageWorktree(worktreePath);
  const pr = mergedPr();
  pr.head.sha = git(worktreePath, ["rev-parse", "HEAD"]);
  const baseRuntime = createTestRuntime({ cwd: sourceRoot, env: { GH_REPO: "wrong/repo" } });

  const runtime: Runtime = {
    ...baseRuntime,
    exec(command, args, options) {
      expect(command).toBe("git");
      assertReadOnlyGit(args, options);

      return baseRuntime.exec(command, args, options);
    },
    async execAsync(command, args, options) {
      if (command === "git") {
        assertReadOnlyGit(args, options);

        return await baseRuntime.execAsync(command, args, options);
      }

      expect(command).toBe("gh");
      expect(args).toContain("--hostname");
      expect(args).toContain("github.com");
      const endpoint = args?.[1];

      if (endpoint?.includes("/commits/") && endpoint.endsWith("/pulls?per_page=100")) {
        return { exitCode: 0, stderr: "", stdout: "[[]]" };
      }

      if (
        endpoint === `repos/${REPOSITORY}/pulls?state=all&per_page=100` &&
        args?.includes("--paginate") &&
        args.includes("--slurp")
      ) {
        return { exitCode: 0, stderr: "", stdout: JSON.stringify([[], [pr]]) };
      }

      const responses = {
        [`repos/${REPOSITORY}/git/ref/heads/develop`]: {
          object: { sha: git(sourceRoot, ["rev-parse", "HEAD"]) }
        },
        [`repos/${REPOSITORY}`]: { default_branch: "develop", full_name: REPOSITORY }
      };

      const value = Object.entries(responses).find(([key]) => key === endpoint)?.[1];

      if (!value) {
        throw new Error(`Unexpected gh arguments: ${args?.join(" ")}`);
      }

      return { exitCode: 0, stderr: "", stdout: JSON.stringify(value) };
    }
  };

  return { baseRuntime, candidate: { sourceRoot, worktreePath }, pr, runtime, sandbox };
}
