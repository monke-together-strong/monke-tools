import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";

import * as z from "zod";

import { runChop } from "./chop.ts";
import { readRepositoryName } from "./cleanup-eligibility.ts";
import { errorMessage, ThrownValueSchema } from "./errors.ts";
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
  /(?:^|\/)(?:README|CHANGELOG|GLOSSARY(?:-MAP)?|AGENTS|CLAUDE|CODING_STANDARDS|CONTRIBUTING|DESIGN|PRODUCT|PR)\.md$|(?:^|\/)(?:docs|plans|reports|\.agents|\.claude|\.codex)\/.+\.md$/u;

function routinePath(file: string, scope: string[]) {
  if (
    scope.length &&
    !scope.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry))
  ) {
    return false;
  }

  return TEST_PATH.test(file) || DOC_PATH.test(file) || SKILL_METADATA.test(file);
}

function requiresVerification(body: string) {
  const sections = body.split(/^ *##[ \t]+Post-Merge Verification\b/imu).slice(1);

  return sections.some((section) => {
    const checks = section.split(/^ *##[ \t]+/mu)[0]?.trim();

    return !checks || !/^Not required:[ \t]+\S.*$/iu.test(checks);
  });
}

function parseRoutineScope(contents: string) {
  const marker = /^<!-- mt: routine-ci(?<paths>(?: [^ \r\n]+)*) -->$/mu.exec(contents);

  return marker?.groups?.paths?.split(" ").filter(Boolean);
}

async function routineScope(runtime: Runtime, cwd: string, merge: string) {
  const contract = "POST_MERGE.md";

  if (runGit(runtime, cwd, ["ls-tree", merge, "--", contract])) {
    return parseRoutineScope(runGit(runtime, cwd, ["show", `${merge}:${contract}`]));
  }

  const local = path.join(cwd, contract);

  if (!existsSync(local)) {
    return [];
  }

  const ignored = runtime.exec("git", ["check-ignore", "-q", contract], {
    allowFailure: true,
    cwd
  });

  if (ignored.exitCode === 1) {
    return [];
  }

  return ignored.exitCode === 0 ? parseRoutineScope(await Bun.file(local).text()) : undefined;
}

export async function isRoutinePr(runtime: Runtime, pr: Pr, view: MergedPr) {
  try {
    if (
      requiresVerification(view.body) ||
      view.isCrossRepository ||
      view.changedFiles === 0 ||
      view.changedFiles > MAX_PR_FILES ||
      readRepositoryName(runtime, pr.sourceCheckout)?.toLowerCase() !== pr.repo.toLowerCase()
    ) {
      return false;
    }

    const scope = await routineScope(runtime, pr.sourceCheckout, view.mergeCommit.oid);

    if (!scope) {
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
          routinePath(file.filename, scope) &&
          (file.previous_filename === undefined
            ? file.status !== "renamed"
            : routinePath(file.previous_filename, scope))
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

/**
 * Find a Git-ignored plan or report that removing the checkout would lose. Only the root folders
 * hold written work. Nested `reports/` folders hold generated test output.
 */
function findUnsavedWriting(runtime: Runtime, source: string, checkout: string) {
  return runGit(runtime, checkout, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "-z",
    "--",
    "plans",
    "reports"
  ])
    .split("\0")
    .find((file) => {
      const written = path.join(checkout, file);

      if (file === "" || lstatSync(written).isSymbolicLink()) {
        return false;
      }

      const saved = path.join(source, file);

      return !existsSync(saved) || !readFileSync(saved).equals(readFileSync(written));
    });
}

/**
 * Return why the checkout or branch was kept, or null when nothing remains to clean. Leave
 * ambiguous cleanup to the caller. A retry can find the worktree already gone.
 */
export function cleanMergedPr(
  runtime: Runtime,
  pr: Pick<Pr, "sourceCheckout" | "repo"> & { checkout: string },
  view: MergedPr
): string | null {
  const { checkout, sourceCheckout: source } = pr;
  const branch = view.headRefName;
  const ref = `refs/heads/${branch}`;

  try {
    if (view.isCrossRepository) {
      return "the PR comes from a fork";
    }

    if (branch === view.baseRefName) {
      return `${branch} is also the base branch`;
    }

    if (readRepositoryName(runtime, source)?.toLowerCase() !== pr.repo.toLowerCase()) {
      return `cannot confirm that ${source} is a checkout of ${pr.repo}`;
    }

    const owner = findRecordedSessionOwner(getMonkeHome(runtime), source, checkout);

    if (owner && owner.repos.length !== 1) {
      return "its Session has worktrees in other repos";
    }

    if (owner && !existsSync(checkout)) {
      return `its Session worktree is missing at ${checkout}`;
    }

    if (!samePath(checkout, source) && existsSync(checkout)) {
      const { forceGitRemoval } = preflightWorktreeRemoval(runtime, source, checkout, {
        force: false
      });

      const { headCommit, headRef } = resolveCheckoutSource(runtime, checkout);

      if (forceGitRemoval) {
        return "the checkout has initialized submodules";
      }

      if (headRef !== ref || headCommit !== view.headRefOid) {
        return `the checkout is not on ${branch} at its merged head`;
      }

      const unsaved = findUnsavedWriting(runtime, source, checkout);

      if (unsaved !== undefined) {
        return `${unsaved} is Git-ignored and differs from or is missing in ${source}`;
      }

      runChop({ ...runtime, cwd: source }, checkout, { force: false });
    }

    const inUse = () =>
      listWorktrees(runtime, source).some((worktree) => worktree.branch === branch);

    const tip = runGit(runtime, source, ["for-each-ref", "--format=%(objectname)", ref]).trim();

    if (inUse()) {
      return `${branch} is still checked out`;
    }

    if (tip === "") {
      return null;
    }

    if (tip !== view.headRefOid) {
      return `local ${branch} is not at the merged head`;
    }

    // Compare and delete in one ref transaction so a concurrent commit survives cleanup.
    runGit(runtime, source, ["update-ref", "--no-deref", "-d", ref, view.headRefOid]);

    // A concurrent checkout can claim the branch without changing its tip. Restore only a missing ref.
    if (inUse()) {
      runGit(runtime, source, ["update-ref", "--no-deref", ref, view.headRefOid, "0".repeat(40)]);

      return `${branch} is still checked out`;
    }

    return null;
  } catch (cause) {
    return errorMessage(ThrownValueSchema.parse(cause));
  }
}
