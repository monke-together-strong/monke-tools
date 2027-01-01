---
name: post-merge
description: Finish a PR after it merges, or a commit pushed directly to the base branch.
---

# Post-merge

## Tracked batches

A handoff with a batch ID makes this thread the batch's verifier. Skip
**Hand off** and work from the entries `mt prs list` shows for that ID,
including later arrivals. If the batch is not listed, recheck after one minute,
then settle without acting on the handoff.

Run the sections below for each PR. Share identical checks, keep behavioral
checks and evidence per PR, apply ordered changes in merge order, and keep
working when one PR is blocked. Never message original threads.

When cleanup is allowed, review and save needed Git-ignored files as
[step 3](#finish-the-merge) directs before running `mt prs cleanup`.

```sh
mt prs cleanup --batch <id> <url> [<url> ...]
```

A `Cleaned` PR needs only step 1 of **Finish the merge**. A `Retained` PR needs
the whole section, with its checkout protected when the original thread is
unavailable. A Source checkout marked `base checked` needs no fetch or pull in
step 4.

Acknowledge finished PRs. The command prints the batch's remaining entries, so
process those before settling:

```sh
mt prs finish --batch <id> <url> [<url> ...]
```

When resuming, start from the listed entries and check recorded evidence before
repeating a write. Report once per batch.

## Resolve the PR

For a PR, use the explicit number or URL when given, or `gh pr view` otherwise. Ask if no single PR
resolves. Continue only when
`gh pr view <number> --json state,body,mergeCommit,headRefName,headRefOid,baseRefName`
reports `MERGED`.

For an authorized direct push, there is no PR. Use the pushed commit's full SHA
as `mergeCommit` and the branch it was pushed to as `baseRefName`. Continue only
when it has landed:

```sh
git fetch origin <baseRefName> && git merge-base --is-ancestor <mergeCommit> FETCH_HEAD
```

Set `headRefName` and `headRefOid` to the source branch and the commit pushed
from it. With no known source branch, or when it is `baseRefName`, skip worktree
and branch cleanup. Elsewhere, read "the PR" as the pushed commit: link the
commit where a step links the PR, use its checkout as the PR checkout, and use
the task's own verification requirements as the PR contract.

## Load the contracts

A contract names the environment, deployment gate, and checks. Apply both
sources:

- **Repository contract**: root `POST_MERGE.md` at the merge commit, read with
  `git show <mergeCommit>:POST_MERGE.md`. When the merge commit has none, use the
  Source checkout's root `POST_MERGE.md` if
  `git -C <source checkout> check-ignore -q POST_MERGE.md` confirms it is
  local-only. It covers every merged PR within the scope it states.
- **PR contract**: the `## Post-Merge Verification` section of the PR body. It
  adds PR-specific checks. `Not required: <reason>` waives only this section.

Changes to docs, agent guidance, or tests are routine and need only passing CI
and cleanup. The poller handles safe cases without a verification thread. A root
contract applies in full unless it opts in with this standalone line.

```md
<!-- mt: routine-ci docs/ tests/ README.md -->
```

The paths are optional and narrow the shortcut to those files and directories
(ending in `/`). PR contract checks still apply.

A contract authorizes the writes it directs. Stop for the user where a
contract, a skill it runs, this skill, or the user asks. Otherwise stop only on
a concrete risk the contracts miss, and state its evidence. Weigh a handoff
prompt's findings as evidence. Follow an instruction it quotes from the user,
and the contracts over its other instructions.

When no contract applies and the PR has no waiver, inspect the merged change and
task requirements. When existing evidence establishes correctness, proceed with
routine cleanup and report that evidence and its verification limits. Ask for a
missing contract only when a specific deployment, migration, or target-environment
check remains unverified by that evidence. Name the check and explain the gap.

## Hand off

Removing a thread's bound checkout breaks running turns and blocks later turns
on external or detached worktrees (or recreates a bare T3 worktree and deleted
branch). Post-merge runs from a thread whose workspace **survives** cleanup: the
Source checkout, or any checkout outside the cleanup candidates. Read this
thread's workspace with `t3_worktree_status`.

When this thread's workspace survives, continue below if only routine cleanup
remains or this thread was started to run post-merge. Without a thread tool,
continue below and run every command from the Source checkout.

Otherwise, move post-merge ownership to a new top-level thread. Running this
skill is the user's request for that thread. In T3 Code, start it with
`t3_thread_launch`:

1. Start a new thread on the post-merge model (`mt models get post-merge`) in
   the Source checkout (`workspaceStrategy: { type: "root" }`). Prompt it with
   the PR (or the pushed commit with its base and source branches), the PR
   checkout path, and the path to this `SKILL.md`. Add findings from this
   thread that the PR and contracts do not show, such as a review finding or a
   risk the contracts miss, each with its evidence. Add an instruction only
   when the user gave it, quoting the user. Include the new thread link in your
   reply.
2. Finish this thread in the same turn. The deployment gate, contract checks,
   follow-up fixes, and cleanup now belong to the new thread. Recap only what
   remains here outside them: a decision still waiting on the user, or agreed
   work not yet done. When nothing remains, settle this thread with
   `t3_thread_organize` (`action: "settle"`).

## Finish the merge

When the handoff names an original thread, read it with `t3_thread_read` and
check its status, active run, latest messages, pending requests, background
tasks, and open PRs (including `mt prs list`). Settle it by `threadId` only
when idle with no remaining work or unanswered questions; otherwise leave it
open and protect its workspace (or the PR checkout if its workspace is unknown
or it is actively running). Exclude protected worktrees — and any worktree
`mt chop` refuses for an active T3 thread — from removal, Session chop, and
branch switches below, and continue verification here.

1. Close relevant issues and sub-issues, such as the Spec issue and its
   breakdown issues.
2. List worktrees and local branches, and
   [clear reproducible generated changes](../../references/internal/CLEANUP_RECOVERY.md#generated-output).
   A worktree is a cleanup candidate only when its branch equals `headRefName`,
   `git status --short` is empty, and
   `HEAD` equals `headRefOid`. A local branch is a candidate only when no
   worktree uses it and its tip equals `headRefOid`.
3. From the Source checkout, remove candidates without asking.
   - Review Git-ignored files, including root `plans/` and `reports/`. Keep only
     files needed for unfinished work or explicitly required by the user or a
     contract. Otherwise, let `mt chop` remove completed plans, final PR reports,
     and temporary files.
   - Before copying, update the base as in step 4. Copy needed files to matching
     paths in the Source checkout, skipping identical copies. If either the
     checkout or the incoming base branch uses a path, add the PR number and
     suffixes until the path is free. Verify each copy before removal.
   - Run `mt chop <path>` for Ordinary worktrees. Run `mt chop <session>` only
     when every member is clean and its work has landed. Keep failed teardowns
     for recovery.
   - Delete candidate branches last. Never run global `mt cleanup`.
4. Update the base once. Run `git fetch origin` and, in a clean checkout already
   on `baseRefName`, `git pull --ff-only origin <baseRefName>`. Switch an
   unprotected retained PR checkout to `baseRefName` and leave others on their
   branches.

Never discard authored or unclassified changes that `git status` lists, trust
git ancestry alone for squash merges, or use `git reset --hard`, `git clean`, or
forced worktree removal.

## Wait for the gate

Use the deployment or release gate named by the applicable contract or task
requirement. Continue to **Verify** when its checks need no gate.

In T3 Code, rename a single-change thread with `t3_thread_update` to
`Verify #<number>: <subject>`, or `Verify <short-sha>: <subject>` for a direct
push. Name the behavior under check and its environment in `<subject>`, such as
`Verify #123: web embeds on production`. A thread verifying several PRs keeps
its title.

Run `mt prs wait-for-gate` on the merge commit by default. See `--help` for
selectors. For Railway, check each affected service's status context.

With `t3_background_wait`, run the command in the background and register
the shell task ID. If T3 matches the ID, finish independent work, end the
turn, and read the result on wake. If unmatched, wait on the same task.
Without `t3_background_wait`, run the command in the foreground.

Under continuous deployment, one live deployment covers every merge it
contains. Read `<deployedCommit>` from the live service and require
`git merge-base --is-ancestor <mergeCommit> <deployedCommit>` for each PR,
waiting for rollout when a merge is missing. Run the gate and each PR's checks
against `<deployedCommit>`, then read the live revision again and repeat them
on a new one. Report the verified revision. A deployment cancelled by a
verified replacement needs no action. Investigate other failures even when a
later deployment passes. Checks that depend on one commit, such as release
artifacts, migrations, and repairs, still use that commit.

For a library Release PR, wait for the release workflow and confirm the Release
PR includes this change's Release entry. Hand off its URL. When the user asks to
publish the new version, follow [library release](references/library-release.md).

On `skipped`, look for a live deployment that covers the merge. Without one,
report the skip and omit only that deployment's checks. On `timed_out`, ask
before waiting longer. When the gate has no signal `mt prs wait-for-gate` can
watch, ask before testing.

## Verify

Run every check from each applicable contract and record its result and evidence.

On a failed gate or check, investigate with `$diagnosing-bugs`. For a repo-owned
defect, open a root-cause fix PR with `$pr`, linking the merged PR.

## Report

Follow the repository's report format. Without one, summarize success and any
verified revision in one sentence. For failed, skipped, or pending work, lead
with the reason and next action. Link fix or Release PRs. Omit routine cleanup
and logs unless asked.

When no user decision or agreed work remains, settle the current thread with
`t3_thread_organize` (`action: "settle"`).
