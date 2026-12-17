---
name: improve-loop
description: Find proven codebase improvements, then land them in waves of small parallel PRs.
disable-model-invocation: true
---

# Improve loop

Coordinate **waves**. Each wave discovers candidates on the default base branch (`origin/main`), proves them, lands a small batch of PRs, and ends on a new `origin/main`. This skill owns coordination between PRs and between waves. The linked skills own work inside one PR.

## Invocation

Run one **lens** per wave. Ask which one when the user names none.

- `architecture`: deepening opportunities.
- `speed`: measured performance wins.
- A custom focus, in the user's words.

Each override is independent, and one never implies another:

| Override | Without it |
| --- | --- |
| `autonomous` | Wait for approval at [Checkpoint 1](#2-gate-and-batch), and before each next wave unless a multi-wave count was requested. |
| `fresh threads` | Ask before launching a base-SHA coordinator or [next-wave](#6-next-wave-or-stop) thread. |
| `auto-merge clean` | Ask before every merge. |
| `draft PRs` | Keep wave branches local until [review and integration](#3-implement-review-integrate) pass, then publish them ready. |
| Wave cap | Three waves, when `autonomous` or a request for several waves gives no count. |
| PR cap | Three improvement PRs per wave. A run-wide PR cap applies only when the user states one. |
| Models | Chosen per [Cross-vendor passes](#cross-vendor-passes). |

Example: `$improve-loop speed, 2 waves in fresh threads, autonomous, ask before merging`

## State

A **run** is one user request and all of its waves. Keep loop state outside git under `$(mt home)/improve-loop/<owner>/<repo>/`:

- `history.md` is the repo's durable **history**, shared by every run. Append each landed wave and PR with its merge commit and post-merge evidence. Append each declined or dropped candidate as `candidate | evidence | reason | what would change it`, and reopen it only when the code or facts behind that reason have changed.
- `runs/<run-id>.md` is the **run ledger**, written only by the thread that currently owns the run. `runs/<run-id>/` holds the run's working artifacts. The ledger records:
  - The run ID (`<UTC date-time>-<lens>`), the originating user request, and the lens.
  - Standing authorizations quoted verbatim from the user: `autonomous`, `fresh threads`, `auto-merge clean`, `draft PRs`, and caps.
  - The remaining wave budget, the remaining run-wide PR budget when the user states one, and every loop-created worktree with its purpose.
  - Per wave: the base SHA, the sub-wave order, the tested [combined head set](#3-implement-review-integrate), and each PR's branch, base ref (`origin/main` or the Sub-wave 1 branch it stacks on), draft or ready state, owned paths, merge order, [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff), and post-merge handoff.

A new run reads `history.md` and starts a fresh run ledger. Its authorizations and budgets come only from its own user request, never from an earlier run's ledger. Update the run ledger at the end of every phase, and update `history.md` whenever a candidate is declined, dropped, parked, closed, or landed, so a continuation can resume from them alone. Before any push, merge, or thread launch, reconcile the ledger with newer user instructions. The latest instruction wins.

Monke home is machine-local. Give a continuation on the same machine the absolute paths, and one on another machine the needed state inline.

## Cross-vendor passes

A **cross-vendor** pass is a read-only delegate on a model from a different vendor than the one that produced the work under test. `mt models get reviewer` lists fallbacks and can resolve to the producer's own vendor, so choose the model explicitly. Use the user's choice first, or pick another vendor from `orchestrator_capabilities` in T3 Code or from the agent harness's subagent tools.

- Record each pass's actual producer and reviewer models in the run ledger.
- When a model the user requested is unavailable, report it and let the user choose the replacement.
- Label a pass **same-vendor** whenever producer and reviewer share a vendor, whether the user chose that or only one vendor is available. Run it on a fresh context.
- A same-vendor pass does not waive the diversity rules in [council](../council/SKILL.md) or [show-me-your-work](../show-me-your-work/SKILL.md). Report each unmet rule under its owning skill.

Give the delegate the evidence and the question. Withhold your verdict.

## 0. Preflight

1. Resolve the canonical `<owner>/<repo>`, host, and default base branch with `gh repo view --json nameWithOwner,defaultBranchRef,url`. `origin/main` below stands for that base branch. `mt prs` tracking and `$merge-pr` support GitHub.com only, so on any other host stop and report before starting PR work.
2. Run `git fetch origin` and record the base branch's head as the wave's **base SHA**.
3. Choose where the wave runs. The Source checkout stays unedited and unbuilt for the whole loop.
   - In T3 Code, `delegate_task` with `isolation: "worktree"` cuts each delegate's checkout from this thread's bound commit. Before dispatching delegates, confirm this thread is bound to a clean worktree at the wave's base SHA, not the Source checkout.
     - When it is bound to a clean non-Source worktree whose `HEAD` is a strict ancestor of the base SHA, such as a later wave continuing in this thread after the previous wave landed, fast-forward it to the base SHA with `git merge --ff-only <base SHA>`.
     - When it is bound to the Source checkout, is dirty, or cannot fast-forward to the base SHA, launch a base-SHA coordinator thread per [the fresh-thread handoff](#6-next-wave-or-stop) if `fresh threads` is authorized. Otherwise, stop and ask the user for a base-SHA worktree thread.
   - Outside T3 Code, and for read-only discovery and measurement anywhere, use a worktree created with `$monke-worktrees` at the base SHA.
4. Build the **caution zone**, the files other work already owns. Candidates inside it wait for that work to land.
   - Every open PR's changed files. Page to the end of both the open PR list and each PR's changed files.
     - In T3 Code: page `pull_request_list` (following `nextCursor` and checking `truncated`), then call `pull_request_read` with `include: ["diff"]` for each PR, following `diff.nextCursor` and checking `diff.truncated`.
     - Elsewhere: raise `gh pr list --state open --json number,headRefName,changedFiles,files --limit <limit>` past its default of 30 until it returns fewer than `<limit>` PRs. When a PR lists fewer `files` than its `changedFiles`, or its list output is otherwise truncated or incomplete, read its files with `gh api --paginate repos/<owner>/<repo>/pulls/<number>/files`.
   - Every worktree in `git worktree list`: its branch diff against the base, plus its uncommitted and untracked files.

   Report every unreadable or truncated PR or worktree as a coverage gap.

## 1. Discover and prove

Discover on the base SHA without committing anything. Pass every discoverer the caution zone and the history's declined candidates. Rank a candidate `Strong` only with evidence from a run or from actual callers and history, never from reading code alone.

- `architecture`: run only the [Explore step](../../imported/improve-codebase-architecture/SKILL.md#1-explore) of improve-codebase-architecture. Apply that skill's recommendation strength labels and ADR-conflict criteria to the candidates. Skip its HTML report and grilling loop unless the user asks to explore interactively. Where feasible, reproduce the friction, such as a test that cannot be written through the current interface or a past change that touched many modules.
- `speed`: follow [speed discovery](SPEED-DISCOVERY.md).
- Custom: state the user's goal as a checkable claim, then find and prove candidates the same way.

## 2. Gate and batch

1. **Worth-it gate.** Send the `Strong` candidates with their evidence through a [cross-vendor pass](#cross-vendor-passes). It tests each against the simpler existing solution and returns `GO`, `NARROWER GO` with the reduced scope, or `DROP`. For a candidate that works around a third-party dependency, the pass also checks whether an **eligible upstream upgrade**, one the repo's release-age and pinning policies allow, already fixes or simplifies it before a custom workaround ships. Record every drop and every candidate below `Strong` in the history.
2. **Batch.** Hillclimb isolation takes precedence.
   - Give each [hillclimb](../hillclimb/SKILL.md) target its own PR. Defer every other candidate, localized or hillclimb, whose files overlap an active hillclimb target so a later wave rediscovers it on the new base. Between two overlapping hillclimb targets, the one with stronger evidence stays active.
   - Put the remaining candidates that touch overlapping files into one `$implement` PR with one commit per candidate.
   - Keep disjoint candidates in separate PRs.
3. **PR cap.** Hold the batch to the per-wave PR cap and to any remaining run-wide PR budget. The per-wave cap bounds rebase cascades and hosted review quota, and resets every wave. Leftover candidates wait for the next wave.
4. **Ownership.** Give each PR its owned paths, and list its siblings' owned paths as off-limits.
5. **Checkpoint 1.** Present one table: candidate, gate verdict, PR, execution path, and merge order. Wait for approval unless the user chose `autonomous`.

## 3. Implement, review, integrate

1. **Delegate.** Start one delegate per PR in its own worktree. Use `delegate_task` with `isolation: "worktree"` in T3 Code, and `$monke-worktrees` elsewhere. In T3 Code, let `delegate_task` create every child checkout. Never create one in the shell, in `task`, or with `$monke-worktrees`. Brief each one with:
   - The base SHA, and this check: before editing or running `mt materialize`, confirm the assigned checkout is clean, on an attached branch, and at the base SHA. After the check passes, a T3 checkout runs `mt materialize` in place when `$monke-worktrees` requires it. On a mismatch, stop and return it, leaving the edits, `HEAD`, and branch as found. Resolve a returned mismatch here:
     - In T3 Code, stop dispatching and realign this thread's base per [Preflight](#0-preflight) step 3.
     - Outside T3 Code, create a worktree at the base SHA with `$monke-worktrees` and assign it.
   - The candidate's scope and evidence as gated, plus constraints and ADRs.
   - Owned and off-limits paths.
   - The verification bar, including the measurement to reproduce for a speed PR.
   - The execution path: `$implement`, or [hillclimb](../hillclimb/SKILL.md) for a speed target per [speed discovery](SPEED-DISCOVERY.md#route).
   - The stop point: a verified, committed local branch with no PR, so this thread decides when CI and hosted review quota are spent. For hillclimb, this replaces only its final PR step. Keep the rest of hillclimb unchanged.
   - Where uncommitted working artifacts go (decision logs and throwaway scratch harnesses): `runs/<run-id>/`, so the PR checkout stays clean for rebases and post-merge cleanup. A benchmark worth keeping is committed per [permanent benchmarks](SPEED-DISCOVERY.md#permanent-benchmarks).
   - What to return: its Review handoff, or an explicit no-win result with evidence when no commit survives.
2. **Draft fan-out**, under `draft PRs` only. Publish each returned branch as a draft with `$pr`, under the budget check in [Publish](#4-publish-and-shepherd) step 1. Push its later heads from this thread, and return a CI failure the branch caused to its delegate. A draft buys early CI signal for an exploratory multi-area hillclimb batch. Some hosted reviewers run on drafts too, so check the repo's review triggers before relying on a draft to defer hosted review quota.
3. **Review.** Record each returned Review handoff in the run ledger, then review the wave in one of two shapes. Either counts one round toward each covered PR's [shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap). Triage with [review fixes](../../references/internal/REVIEW_FIXES.md) and return loop-worthy findings to the owning branch's delegate.
   - **Per branch**, for a single PR or small unrelated PRs: run a [cross-vendor pass](#cross-vendor-passes) on each committed branch with its evidence and triage ledger.
   - **Batch consolidation**, when the wave holds several substantive or hillclimb PRs, or sibling branches duplicate helpers, caching, or safety checks: convene one smart [council](../council/SKILL.md) over every branch together, with each branch's evidence and triage ledger. Ask it for:
     - Correctness, security, and parity shortcuts taken while hillclimbing.
     - Duplicated primitives that belong in a shared **Foundation PR**, which deepens the one primitive so siblings stop forking it.
     - Pre-existing baseline or CI flakes, each split into its own small baseline-fix PR.
4. **Extract.** A Foundation or baseline-fix PR that consolidation calls for is a batching decision, taken here whatever its review-fix triage class.
   - **Budget.** Before briefing a delegate, count the extracted PR against the per-wave PR cap and any remaining run-wide PR budget. It counts against a user-stated run-wide budget unless the user explicitly exempted it. Stop and ask when it would exceed that budget, even under `autonomous`.
   - **Approval.** Extraction changes the approved PR set, and can change scope and merge order or take the wave past the per-wave PR cap. Before briefing a delegate, present the revised table at [Checkpoint 1](#2-gate-and-batch) and wait for approval unless the user chose `autonomous`.
   - **Review rounds.** Every review here counts toward each covered PR's shared round cap per step 3. At an exhausted cap, hand off as the [shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap) requires instead of starting another round.
   - **Rework.** Brief a delegate for the extracted PR per step 1, with its own verification bar and Review handoff. Have each dependent's delegate rebase onto the Foundation branch and drop its fork.
   - **Sub-waves.** Split the wave into **sub-waves**, and record each PR's sub-wave and base ref in the run ledger. Sub-wave 1 holds the extracted and independent PRs, each based on `origin/main`. Sub-wave 2 holds the **dependents**, each stacked on the Sub-wave 1 branch recorded as its base ref, usually the Foundation branch. A dependent stays unpublished, or a draft under `draft PRs`, until [Land](#5-land) releases it.
   - **Re-review.** Without `draft PRs`, run a per-branch review on the extracted branch and on each reworked dependent's new head. Under `draft PRs`, follow this order:
     1. Publish the extracted branch as a draft with `$pr`, spending one budget slot per [Publish](#4-publish-and-shepherd) step 1, and confirm the branch exists on `origin`.
     2. Retarget each existing dependent draft's base to the Foundation branch. Reusing the draft spends no budget slot.
     3. Push each reworked dependent's rebased head to its existing draft.
     4. Run the per-branch review on the extracted PR and on each reworked dependent's new head.
5. **Integrate.**
   - Trial-merge every pair of sibling branches with `git merge-tree --write-tree <a> <b>`. Resolve every conflict before the combined merge below, in one of two ways:
     - Fold the pair into one PR. A folded PR carries both Review handoffs with their rounds summed, and repeats verification and step 3 on its combined head before publishing. Under `draft PRs`, it keeps one draft and closes the other.
     - Set the merge order and have the later branch's delegate rebase onto the earlier one, then repeat verification and a per-branch review on its new head. The later branch becomes a Sub-wave 2 dependent of the earlier one per step 4. Under `draft PRs`, retarget its draft to the earlier branch, then push the rebased head.
   - When the wave has more than one PR, merge every wave branch in merge order into a disposable scratch worktree created with `$monke-worktrees` at the base SHA. With the conflicts resolved, every merge applies cleanly. On that combined head, run the static checks and the full or combined affected test suite, which catch cross-PR runtime and concurrency interactions that pass per branch. For `speed`, also rerun the paired benchmarks against the base SHA, so the wins compose instead of cannibalizing each other.
   - Bisect a combined-only failure across the merged branches and return it to the branch that owns the fix. Repeat the combined check after every fix until it passes. Then record in the run ledger the final merge order and the **combined head set**, the SHA of each wave branch in the passing combined check.

## 4. Publish and shepherd

When the wave has sub-waves, take Sub-wave 1 through this phase and [Land](#5-land) first. Each Sub-wave 2 dependent stays local, or a draft under `draft PRs`, until Land step 6 releases it.

1. Publish each branch with `$pr` from this thread on its recorded base ref, so this thread owns tracking, links, and watches for every wave PR. Under `draft PRs`, bring each draft's title and body up to its final head with `$pr` and mark it ready instead of publishing it again. Before every publication, draft or ready, baseline fixes included, check any remaining run-wide PR budget, then decrement it in the run ledger. Marking a draft ready spends no second budget slot.
2. Shepherd every PR with `$shepherd-pr`, carrying its Review handoff. Every `$shepherd-pr` pass in this loop, here and in [Land](#5-land), stops at **merge-ready** and never invokes `$merge-pr`, even under `auto-merge clean`. Land owns every merge. Record the Review handoff each pass reports.
3. **Baseline break.** When shepherding traces a failure to `origin/main` and it blocks more than one wave PR, fix it in its own small PR from `origin/main`. It sits outside the per-wave PR cap, but counts against a user-stated run-wide PR budget unless the user explicitly exempted baseline fixes. Stop and ask when it would exceed that budget. Hold it at merge-ready and land it first through [Land](#5-land), then rebase the wave PRs onto the new `origin/main`.
4. **Value re-check.** After any review or correctness fix, measure the PR's value again. Check a speed PR per [re-benchmark after fixes](SPEED-DISCOVERY.md#re-benchmark-after-fixes), and check other PRs by their scope and behavior delta against the gated candidate. When fixes shrink the gain below what the added complexity or memory is worth, or add behavior the gate never saw, close the PR or park it for the user. Record the reason in the history.
5. **Combined re-check.** When a fix or rebase, here or in [Land](#5-land), moves a wave branch off the recorded combined head set, rerun the affected combined checks from [Integrate](#3-implement-review-integrate) before landing. First rebase each dependent whose base ref moved onto that ref's new head. Then merge the unlanded wave heads in merge order over the current `origin/main`, and for `speed` rerun the combined paired benchmarks too. Record the updated combined head set in the run ledger.

## 5. Land

1. Classify every merge-ready PR, baseline fixes included, and record the head SHA it was classified on as its **classified head** in the run ledger. **Needs judgment** takes precedence.
   - **Needs judgment**: a user-visible behavior change, a large structural refactor, or a surfaced pre-existing bug. Get a fresh read-only review or a smart [council](../council/SKILL.md), then give the user the verdict. Merge only on the user's explicit approval of that PR, even under `auto-merge clean`.
   - **Clean**: no Needs-judgment trigger, green CI, reviews resolved, and scope and value as gated.
2. Merge only with the user's authorization, as `$merge-pr` defines it. `auto-merge clean` covers Clean PRs only.
3. Land one PR at a time in merge order, invoking `$merge-pr` directly. Pass the PR's classified head as the head shepherding verified, so `$merge-pr` matches that SHA with `--match-head-commit` and never the live `headRefOid` it reads at merge time. When `$merge-pr` reports that the head moved after classification, re-establish merge-readiness on the new head before invoking it again: re-run `$shepherd-pr` to merge-ready, run the [value and combined re-checks](#4-publish-and-shepherd), and classify the PR again per step 1. Start the next landing only after the previous PR's post-merge verification **resolves**. Verification resolves when [post-merge](../post-merge/SKILL.md) finishes with every required check passed with evidence or skipped as post-merge authorizes. Before landing the next PR:
   - Re-run `$shepherd-pr` to merge-ready against the updated `origin/main`, and record the updated Review handoff.
   - Run the [value and combined re-checks](#4-publish-and-shepherd) when its head changed. For a speed PR, also follow [re-benchmark after fixes](SPEED-DISCOVERY.md#re-benchmark-after-fixes) whenever its triggers apply.
   - When its head changed, classify it again per step 1 and record the new classified head before invoking `$merge-pr`.
4. **Post-merge handoff.** When [post-merge](../post-merge/SKILL.md#hand-off) hands verification to another thread, this thread still owns the wave:
   - Launch that thread with `notifyOnCompletion: true` when the agent harness supports it.
   - Record its `link`, thread ID, `environmentId` when remote, and T3 `runId` in the run ledger.
   - Keep this thread unsettled, recap the rest of the wave as agreed work, and end the turn as post-merge requires.
5. **Resume.** Read the handoff thread's report and evidence. While it still runs in T3 Code, call `t3_thread_wait` with the recorded IDs (`environmentId` when remote) and follow its `next` rule. A `t3_thread_wait` timeout is only a wait timeout. A gate that reports `timed_out` escalates to the user per [post-merge](../post-merge/SKILL.md#wait-for-the-gate).
6. **Sub-wave 2.** Release a dependent only after the PR it stacks on, usually the Foundation PR, has landed and its post-merge verification has resolved. Then:
   - Under `draft PRs`, retarget its draft to the base branch.
   - Rebase it onto the updated `origin/main`, leaving out the landed PR's pre-merge commits, and record `origin/main` as its base ref. Under `draft PRs`, push the rebased head to its draft.
   - Run the [value and combined re-checks](#4-publish-and-shepherd) on its new head.
   - Take it through [Publish and shepherd](#4-publish-and-shepherd) and steps 1 to 5: publish it or mark its draft ready, shepherd it to merge-ready, and land it in merge order.
7. **Wave completion.** The wave is complete when every wave PR has landed, or been closed or parked, and every landed PR's post-merge verification has resolved. A failed gate or check stops further landings.

## 6. Next wave or stop

Close the wave:

1. Append the landed PRs, the new `origin/main` SHA, and every declined or dropped candidate with its reason to the history. Update the remaining wave and run-wide PR budgets in the run ledger.
2. Release disposable loop-created worktrees with `$monke-worktrees` once the ledger holds their findings and evidence: discovery, scratch speed-proof, combined integration, dropped branches, and closed PRs. Retain parked PRs and any checkout with unclassified changes or an active thread.

Stop the loop when any of these holds, and report which:

1. No candidate survived the worth-it gate.
2. The speed lens found no reproducible deterministic win above its threshold. Report stochastic leads with their [routing](SPEED-DISCOVERY.md#route).
3. The wave budget, or a user-stated run-wide PR budget, is spent.
4. A break on `origin/main` is unresolved, a post-merge gate or check failed, or the remaining work is concretely blocked.

Otherwise report the wave's results with the history and run ledger paths, then answer two questions separately:

- **Whether** to continue. `autonomous`, or a requested multi-wave count with wave budget remaining, starts the next wave without asking. That wave still waits at [Checkpoint 1](#2-gate-and-batch) unless `autonomous` is set. Otherwise ask.
- **Where** it runs. `fresh threads` puts it in a fresh thread. Without that authorization, ask whether to use a fresh thread, or continue in this thread when the next wave starts without asking.

Hand a fresh thread this prompt: the path to this `SKILL.md`, the history and run ledger per [State](#state), the lens, the remaining budgets, and the standing authorizations quoted verbatim.

- In T3 Code, call `t3_thread_launch` with `workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true }`.
- Elsewhere, give the user the prompt and paths for a fresh thread, or continue in this thread under `autonomous`.
