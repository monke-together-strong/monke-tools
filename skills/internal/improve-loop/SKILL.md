---
name: improve-loop
description: Find proven codebase improvements, then land them in waves of small parallel PRs.
disable-model-invocation: true
---

# Improve loop

Coordinate **waves**: each wave discovers candidates on `origin/main`, proves them, lands a small batch of PRs, and ends on a new `origin/main`. This skill owns the coordination between PRs and between waves. The linked skills own everything inside one PR.

## Invocation

Run one **lens** per wave. Ask which one when the user names none.

- `architecture`: deepening opportunities.
- `speed`: measured performance wins.
- A custom focus, in the user's words.

Defaults hold unless the user states an override:

| Override | Default |
| --- | --- |
| `autonomous` | Wait for approval at [Checkpoint 1](#2-gate-and-batch) and before each next wave. |
| Wave cap | Three waves, when `autonomous` or a request for several waves gives no count. |
| `auto-merge clean` | Ask before every merge. |
| PR cap | Three PRs per wave. |
| Models | Chosen per [Cross-vendor passes](#cross-vendor-passes). |

## Wave ledger

Keep one ledger per repo at `$(mt home)/improve-loop/<owner>-<repo>.md`, outside git. Read an existing one before discovery. Update it at the end of every phase so a fresh thread can resume from it alone. It records:

- The lens, overrides, standing merge authorization, and remaining wave budget.
- Per wave: number, base SHA, each in-flight PR with its branch, owned paths, and merge order, and each landed PR with its merge commit and post-merge evidence.
- Declined and dropped candidates, each as `candidate | evidence | reason | what would change it`. Reopen one only when the code or facts its reason rests on have changed.

## Cross-vendor passes

A **cross-vendor** pass is a read-only delegate on a model from a different vendor than the one that produced the work under test. `mt models get reviewer` lists fallbacks and can resolve to the producer's own vendor, so choose the model explicitly: the user's choice first, otherwise another vendor from `orchestrator_capabilities` in T3 Code or from the harness's subagent tools. When only one vendor is available, run the pass on a fresh context and report it as same-vendor.

Give the delegate the evidence and the question. Withhold your verdict.

## 0. Preflight

1. Run `git fetch origin` and record `origin/main` as the wave's base SHA in the ledger.
2. Read and measure in a checkout at the base SHA. The Source checkout stays unedited and unbuilt for the whole loop, so create a worktree with `$monke-worktrees` when this thread is bound to it.
3. Build the **caution zone**: the files changed by each open PR (`gh pr list --state open --json number,headRefName,files`) and by each branch checked out in `git worktree list`. Candidates inside it wait for the owning work to land.

## 1. Discover and prove

Discover on the base SHA without committing anything. Pass every discoverer the caution zone and the ledger's declined candidates. Rank a candidate `Strong` only with evidence from a run or from actual callers and history, never from reading code alone.

- `architecture`: run only the [Explore step](../../imported/improve-codebase-architecture/SKILL.md#1-explore) of improve-codebase-architecture and rank its candidates by that skill's recommendation strength. Skip its HTML report and grilling loop unless the user asks to explore interactively. Where feasible, reproduce the friction: the test that cannot be written through the current interface, or the change that touched many modules.
- `speed`: follow [speed discovery](SPEED-DISCOVERY.md).
- Custom: state the user's goal as a checkable claim, then find and prove candidates the same way.

## 2. Gate and batch

1. **Worth-it gate.** Send the `Strong` candidates with their evidence through a [cross-vendor pass](#cross-vendor-passes). It tests each against the simpler existing solution and returns `GO`, `NARROWER GO` with the reduced scope, or `DROP`. Record every drop and every candidate below `Strong` in the ledger.
2. **Batch.** Put candidates that touch overlapping files into one PR with one commit per candidate. Keep disjoint candidates in separate PRs. Hold the wave to the PR cap, which bounds rebase cascades and hosted review quota, and defer the rest to the next wave.
3. **Ownership.** Give each PR its owned paths, and list its siblings' owned paths as off-limits.
4. **Checkpoint 1.** Present one table: candidate, gate verdict, PR, execution path, and merge order. Wait for approval unless the user chose `autonomous`.

## 3. Implement, review, trial-merge

1. Start one delegate per PR in its own worktree: `delegate_task` with `isolation: "worktree"` in T3 Code, `$monke-worktrees` elsewhere. A delegate that needs dependencies or resources runs `mt materialize`. Brief each one with:
   - The base SHA. T3 cuts the worktree from this thread's commit, so the delegate first moves its new branch to the base SHA when they differ.
   - The candidate's scope and evidence as gated, plus constraints and ADRs.
   - Owned and off-limits paths.
   - The verification bar, including the measurement to reproduce for a speed PR.
   - The execution path: `$implement`, or [hillclimb](../hillclimb/SKILL.md) for a speed target per [speed discovery](SPEED-DISCOVERY.md#route).
   - The stop point: a verified, committed local branch. This replaces hillclimb's own PR step, so review and trial-merge run before any CI or hosted review quota is spent.
2. Run a [cross-vendor pass](#cross-vendor-passes) on each committed branch with its evidence. Triage with [review fixes](../../references/internal/REVIEW_FIXES.md) and return loop-worthy findings to the branch's delegate. Each pass counts toward that PR's [shared round cap](../../references/internal/REVIEW_FIXES.md#shared-round-cap).
3. Trial-merge every pair of sibling branches with `git merge-tree --write-tree <a> <b>`. On a conflict, fold the pair into one PR or fix the merge order and plan the rebase. Record the final merge order.

## 4. Publish and shepherd

1. Publish each branch with `$pr` from this thread, so this thread owns tracking, links, and watches for every wave PR. Delegates never watch.
2. Shepherd every PR with `$shepherd-pr`.
3. **Baseline break.** When shepherding traces a failure to `main` and it blocks more than one wave PR, fix it in its own small PR from `origin/main`. Land that first, then refresh the wave PRs.
4. **Value re-check.** After any review or correctness fix, measure the PR's value again: the paired benchmark for a speed PR, the scope and behavior delta against the gated candidate for the rest. When the fixes shrink the gain below what the added complexity or memory is worth, or add behavior the gate never saw, close the PR or park it for the user. Record the reason in the ledger.

## 5. Land

1. Sort merge-ready PRs:
   - **Clean**: green CI, reviews resolved, scope and value as gated.
   - **Needs judgment**: a behavior change, a large refactor, or a surfaced pre-existing bug. Get a fresh read-only review or a smart [council](../council/SKILL.md), then give the user the verdict.
2. Merge only with the user's authorization, as `$merge-pr` defines it. `auto-merge clean` covers Clean PRs only.
3. Land one PR at a time with `$merge-pr`, in merge order. Before the next one, rebase it when its files overlap the landed PR or its CI predates the new `origin/main`, and wait for green CI on the new head.
4. **Wave completion.** When [post-merge](../post-merge/SKILL.md#hand-off) hands verification to another thread, this thread still owns the wave. Record that thread's `link` in the ledger, keep this thread unsettled, and wait on that thread (`t3_thread_wait` in T3 Code) for each check's result. The wave is complete when every landed PR's required post-merge checks have passed with evidence. A failed gate or check stops further landings.

## 6. Next wave or stop

Update the ledger with the landed PRs, the new `origin/main` SHA, and every declined or dropped candidate with its reason.

Stop the loop when any of these holds, and report which:

1. No candidate survived the worth-it gate.
2. The speed lens found no reproducible deterministic win above its threshold. Report stochastic leads with their [routing](SPEED-DISCOVERY.md#route).
3. The wave or PR budget is spent.
4. A break on `main` is unresolved, a post-merge gate or check failed, or the remaining work is concretely blocked.

Otherwise report the wave's results and the ledger path, then ask whether to start the next wave. `autonomous`, or a request for several waves, starts it without asking. Each wave runs in a fresh thread, and starting the wave is the user's request for that thread. In T3 Code, use `t3_thread_launch` with a worktree from `origin/main`. Prompt it with the path to this `SKILL.md`, the ledger path, the lens, the remaining budget, and the standing permissions quoted from the user.
