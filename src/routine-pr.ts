import { existsSync } from "node:fs";
import path from "node:path";

import * as z from "zod";

import { runChop } from "./chop.ts";
import { readRepositoryName } from "./cleanup-eligibility.ts";
import { listWorktrees, resolveCheckoutSource, runGit } from "./git.ts";
import { samePath } from "./path-identity.ts";
import { getMonkeHome } from "./runtime.ts";
import { findRecordedSessionOwner } from "./session-state-store.ts";
import type { Runtime } from "./types.ts";
import { preflightWorktreeRemoval } from "./worktree-safety.ts";

const CommitSchema = z.string().regex(/^[0-9a-f]{40}$/u);

export const MergedPrSchema = z.object({
  baseRefName: z.string().min(1),
  body: z.string(),
  changedFiles: z.number().int().nonnegative(),
  headRefName: z.string().min(1),
  headRefOid: CommitSchema,
  isCrossRepository: z.boolean(),
  mergeCommit: z.object({ oid: CommitSchema }),
  state: z.literal("MERGED")
});

type MergedPr = z.infer<typeof MergedPrSchema>;

interface Pr {
  number: number;
  repo: string;
  sourceCheckout: string;
  url: string;
}

// The GitHub pull request files endpoint returns at most 3,000 files across all pages.
const MAX_PR_FILES = 3000;

const FilePagesSchema = z.array(
  z.array(
    z.object({
      filename: z.string(),
      previous_filename: z.string().optional(),
      status: z.string()
    })
  )
);

const ChecksSchema = z.array(z.object({ bucket: z.enum(["pass", "skipping"]), state: z.string() }));

const TEST_PATH = /(?:^|\/)(?:(?:tests|__tests__)\/.*|[^/]+\.(?:test|spec))\.[cm]?[jt]sx?$/u;
const SKILL_METADATA = /^\.agents\/skills\/[^/]+\/agents\/openai\.ya?ml$/u;

const DOC_PATH =
  /(?:^|\/)(?:README|CHANGELOG|GLOSSARY|AGENTS|CLAUDE)\.md$|^(?:docs|reports|\.agents|\.claude|\.codex)\/.+\.md$/u;

function routinePath(file: string) {
  return TEST_PATH.test(file) || DOC_PATH.test(file) || SKILL_METADATA.test(file);
}

function requiresVerification(body: string) {
  const sections = body.split(/^ *##[ \t]+Post-Merge Verification\b/imu).slice(1);

  return sections.some((section) => {
    const checks = section.split(/^ *##[ \t]+/mu)[0]?.trim();

    return !checks || !/^Not required:[ \t]+\S.*$/iu.test(checks);
  });
}

async function permitsRoutineCi(runtime: Runtime, cwd: string, merge: string) {
  const contract = "POST_MERGE.md";
  const marker = /^<!-- mt: routine-ci -->$/mu;

  if (runGit(runtime, cwd, ["ls-tree", merge, "--", contract])) {
    return marker.test(runGit(runtime, cwd, ["show", `${merge}:${contract}`]));
  }

  const local = path.join(cwd, contract);

  if (!existsSync(local)) {
    return true;
  }

  const ignored = runtime.exec("git", ["check-ignore", "-q", contract], {
    allowFailure: true,
    cwd
  });

  return (
    ignored.exitCode === 1 || (ignored.exitCode === 0 && marker.test(await Bun.file(local).text()))
  );
}

export async function isRoutinePr(runtime: Runtime, pr: Pr, view: MergedPr) {
  try {
    if (
      requiresVerification(view.body) ||
      view.isCrossRepository ||
      view.changedFiles === 0 ||
      view.changedFiles > MAX_PR_FILES ||
      readRepositoryName(runtime, pr.sourceCheckout)?.toLowerCase() !== pr.repo.toLowerCase() ||
      !(await permitsRoutineCi(runtime, pr.sourceCheckout, view.mergeCommit.oid))
    ) {
      return false;
    }

    const options = { cwd: pr.sourceCheckout, timeoutSeconds: 30 };

    const files = await runtime.execAsync(
      "gh",
      [
        "api",
        `repos/${pr.repo}/pulls/${pr.number}/files?per_page=100`,
        "--hostname",
        "github.com",
        "--paginate",
        "--slurp"
      ],
      options
    );

    const paths = FilePagesSchema.parse(JSON.parse(files.stdout)).flat();

    if (
      paths.length !== view.changedFiles ||
      !paths.every(
        (file) =>
          routinePath(file.filename) &&
          (file.previous_filename === undefined
            ? file.status !== "renamed"
            : routinePath(file.previous_filename))
      )
    ) {
      return false;
    }

    const checks = await runtime.execAsync(
      "gh",
      ["pr", "checks", pr.url, "--json", "bucket,state"],
      options
    );

    return ChecksSchema.parse(JSON.parse(checks.stdout)).some(
      (check) => check.state === "SUCCESS" && check.bucket === "pass"
    );
  } catch {
    return false;
  }
}

/** Leave ambiguous cleanup to the verification thread. A retry can find the worktree already gone. */
export function cleanRoutinePr(
  runtime: Runtime,
  pr: Pick<Pr, "sourceCheckout" | "repo"> & { checkout: string },
  view: MergedPr
) {
  const { checkout, sourceCheckout: source } = pr;
  const branch = view.headRefName;
  const ref = `refs/heads/${branch}`;

  try {
    if (
      view.isCrossRepository ||
      branch === view.baseRefName ||
      readRepositoryName(runtime, source)?.toLowerCase() !== pr.repo.toLowerCase()
    ) {
      return false;
    }

    const owner = findRecordedSessionOwner(getMonkeHome(runtime), source, checkout);

    if (owner && (owner.repos.length !== 1 || !existsSync(checkout))) {
      return false;
    }

    if (!samePath(checkout, source) && existsSync(checkout)) {
      const { forceGitRemoval } = preflightWorktreeRemoval(runtime, source, checkout, {
        force: false
      });

      const { headCommit, headRef } = resolveCheckoutSource(runtime, checkout);

      if (forceGitRemoval || headRef !== ref || headCommit !== view.headRefOid) {
        return false;
      }

      runChop({ ...runtime, cwd: source }, checkout, { force: false });
    }

    if (listWorktrees(runtime, source).some((worktree) => worktree.branch === branch)) {
      return false;
    }

    const tip = runGit(runtime, source, ["for-each-ref", "--format=%(objectname)", ref]).trim();

    if (tip === "") {
      return true;
    }

    if (tip !== view.headRefOid) {
      return false;
    }

    // Compare and delete in one ref transaction so a concurrent commit survives cleanup.
    runGit(runtime, source, ["update-ref", "--no-deref", "-d", ref, view.headRefOid]);

    return true;
  } catch {
    return false;
  }
}
