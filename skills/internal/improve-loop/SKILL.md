---
name: improve-loop
description: Find proven codebase improvements, then land them in waves of small parallel PRs.
disable-model-invocation: true
---

# Improve loop

A **wave** proves candidates on `origin/main` (the default base branch), lands a small batch of PRs, and ends on a new `origin/main`. Linked skills own the work inside one PR.

## Invocation

Run one **lens** per wave, and ask when none is named: `architecture`, `speed`, or a custom focus.

Overrides are independent:

- `autonomous`: skip the waits at [Checkpoint 1](#2-gate-and-batch) and between waves.
- `fresh threads`: launch threads without asking.
- `auto-merge clean`: merge [Clean](#5-land) PRs without asking.
- Wave cap: default three.
- PR cap: default three per wave, run-wide only when the user states one.
- Models: default per [Cross-vendor passes](#cross-vendor-passes).

Example: `$improve-loop speed, 2 waves in fresh threads, autonomous, ask before merging`

## State

A **run** is one user request and its waves. Keep state outside git under `$(mt home)/improve-loop/<owner>/<repo>/`, so a continuation resumes from it alone:

- `history.md`, shared by every run: landed waves and PRs, plus each declined or dropped candidate as `candidate | evidence | reason | what would change it`. Reopen a candidate only when those facts changed.
- `runs/<run-id>.md`, one run's state: the user request, standing authorizations, remaining budgets, and each wave PR's state and [Review handoff](../../references/internal/REVIEW_FIXES.md#review-handoff). `runs/<run-id>/` holds uncommitted scratch harnesses and decision logs.

Authorizations and budgets come only from the run's own request, never from an earlier run. Reconcile the run file with newer user instructions before any push, merge, or thread launch.

## Cross-vendor passes

A **cross-vendor** pass is a read-only delegate on a model from a different vendor than the work's producer. Give it the evidence and withhold your verdict.

- Choose the model explicitly, because `mt models get reviewer` can fall back to the producer's vendor.
- When both share a vendor, by request or necessity, label the pass **same-vendor** and run it in a fresh context. It does not waive the diversity rules in [council](../council/SKILL.md) or [show-me-your-work](../show-me-your-work/SKILL.md).

## 0. Preflight

1. Stop before PR work unless the repo is on GitHub.com, the only host `mt prs` and `$merge-pr` support.
2. Run `git fetch origin` and pin the base branch's head as the **base SHA**.
3. Never edit or build in the Source checkout. Run the wave from a clean base-SHA worktree: fast-forward this thread's clean non-Source worktree, launch a base-SHA worktree thread under `fresh threads`, or ask for one.
4. Build the **caution zone**: every changed or untracked file in every open PR and active worktree. Report each unreadable or truncated source as a gap. Candidates inside it wait for that work to land.

## 1. Discover and prove

Prove candidates on the base SHA without committing. Pass every discoverer the caution zone and `history.md`. Rank a candidate `Strong` only with evidence from a run, actual callers, or history.

- `architecture`: run only the [Explore step](../../imported/improve-codebase-architecture/SKILL.md#1-explore). Skip the HTML report and grilling loop unless the user asks.
- `speed`: follow [speed discovery](SPEED-DISCOVERY.md).
- Custom: state the goal as a checkable claim.

## 2. Gate and batch

1. **Worth-it gate.** A [cross-vendor pass](#cross-vendor-passes) tests each `Strong` candidate against the simpler existing solution and returns `GO`, `NARROWER GO`, or `DROP`. For a dependency workaround, it first checks whether an **eligible upstream upgrade**, one the repo's release-age and pinning policies allow, fixes the problem. Log every drop and every candidate below `Strong` in `history.md`.
2. **Batch.**
   - Give each [hillclimb](../hillclimb/SKILL.md) target its own PR, and defer every candidate whose files overlap it.
   - Group the remaining overlapping candidates into one `$implement` PR, one commit each, and keep disjoint candidates separate.
3. **Cap and own.** Hold the batch to the PR caps, and give each PR exclusive owned paths.
4. **Checkpoint 1.** Present one table: candidate, gate verdict, PR, execution path, and merge order. Wait for approval unless `autonomous`.

## 3. Implement, review, integrate

1. **Delegate** one PR per clean base-SHA worktree: `delegate_task` with `isolation: "worktree"` in T3 Code, `$monke-worktrees` elsewhere, and `mt materialize` when required.
   - Each delegate runs `$implement`, or [hillclimb](../hillclimb/SKILL.md) per [speed routing](SPEED-DISCOVERY.md#route), inside its owned paths.
   - It stops at a committed local branch with a Review handoff and no PR, which replaces hillclimb's final PR step. Benchmarks worth keeping follow [permanent benchmarks](SPEED-DISCOVERY.md#permanent-benchmarks).
2. **Review** per [review fixes](../../references/internal/REVIEW_FIXES.md):
   - Small or unrelated PRs: one [cross-vendor pass](#cross-vendor-passes) per branch.
   - Several substantive or hillclimb PRs sharing helpers, caching, or safety checks: one smart [council](../council/SKILL.md) over the whole wave. Ask it for hillclimbing shortcuts, duplicated primitives to extract into a **Foundation PR**, and pre-existing baseline flakes to split into baseline-fix PRs.
3. **Extract.** An extracted Foundation or baseline-fix PR counts against the PR caps and returns to Checkpoint 1 unless `autonomous`. Rebase dependents onto the Foundation branch, then split the wave:
   - **Sub-wave 1**: the extracted and independent PRs.
   - **Sub-wave 2**: the dependents, held unpublished until [Land](#5-land) releases them.
4. **Integrate.**
   - Trial-merge every sibling pair with `git merge-tree --write-tree`. Resolve a conflict by folding the pair into one PR, or by rebasing the later branch into Sub-wave 2.
   - For a multi-PR wave, merge every branch in merge order into a disposable `$monke-worktrees` scratch worktree at the base SHA. Run the **combined checks** there: the static checks and the full or combined affected tests, plus the combined paired benchmarks for `speed`. Bisect combined-only failures.

An exploratory batch may push drafts early for CI signal after checking the repo's review triggers, marking them ready only after review and integration pass.

## 4. Publish and shepherd

Take Sub-wave 1 through this phase and [Land](#5-land) before releasing Sub-wave 2.

1. Publish each branch from this thread with `$pr`, within any run-wide PR budget.
2. Shepherd each PR with `$shepherd-pr` to **merge-ready**, never invoking `$merge-pr`.
3. **Baseline break.** Fix a failure on `origin/main` that blocks several wave PRs in a small separate PR. It sits outside the per-wave cap, but counts toward a user-stated run-wide budget unless exempted. Land it first, then rebase the wave.
4. **Re-check.** After any fix or rebase, rerun the affected combined checks and measure the PR's value again, per [re-benchmark after fixes](SPEED-DISCOVERY.md#re-benchmark-after-fixes) for `speed`. Close or park a PR no longer worth shipping, and log it in `history.md`.

## 5. Land

1. **Classify** each merge-ready PR on its verified head SHA:
   - **Needs judgment**: a user-visible behavior change, a large refactor, or a surfaced pre-existing bug. Get a fresh review or a smart [council](../council/SKILL.md), then merge only on the user's explicit approval of that PR, even under `auto-merge clean`.
   - **Clean**: every other PR.
2. **Merge** sequentially in merge order with the user's authorization, which `auto-merge clean` gives for Clean PRs only. Pin `$merge-pr` to the classified head SHA. Whenever a head moves, re-shepherd, repeat the [re-check](#4-publish-and-shepherd), and classify again.
3. **Verify.** Land the next PR only after [post-merge](../post-merge/SKILL.md) verification passes. When post-merge hands off to another thread, track it, stay unsettled, and wait for its result. A failed gate or check stops further landings.
4. **Re-shepherd** the remaining PRs against the updated `origin/main`.
5. **Release Sub-wave 2.** After a dependent's base PR lands and passes verification, rebase it onto `origin/main`, re-check it, then publish, shepherd, and land it.

## 6. Next wave or stop

Record outcomes in `history.md`, update the budgets, and release disposable loop worktrees with `$monke-worktrees`.

Stop, and report why, when any of these holds:

- No candidate survived the gate.
- `speed` found no deterministic win above its threshold. Report stochastic leads per [routing](SPEED-DISCOVERY.md#route).
- The wave budget or a run-wide PR budget is spent.
- `origin/main` is broken, post-merge verification failed, or the remaining work is blocked.

Otherwise report the results, then:

- **Continue** without asking under `autonomous` or a remaining multi-wave count. Otherwise ask.
- **Run the next wave** in a fresh base-SHA thread under `fresh threads`: in T3 Code, `t3_thread_launch` a worktree thread on `origin/main`, passing this skill's path, the state paths, the lens, the remaining budgets, and the authorizations. Otherwise ask, or continue in this thread.
