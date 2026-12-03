---
name: retro-sweep
description: Run a retrospective across every T3 thread since the last sweep or the past week, reporting repo and global environment fixes.
disable-model-invocation: true
---

# Retro sweep

Apply the [retro](../retro/SKILL.md) rubric to the threads the user started recently, and report fixes to the agent **environment**: repo guidance, checks, docs, skills, global instructions, and tools. The sweep is report-only. The human decides what to change. Product bugs met along the way go to the report's Out of scope list as one-liners.

State lives in `$(mt home)/agent-retrospectives/`:

- `reports/`: one `*-retro-sweep.md` report per sweep, beside legacy `*-retrospective.md` reports and their companion files. Each report has a `Window: <start> to <end>` line in ISO UTC.
- `reports/*-retro-sweep-evidence.md`: companion worker returns and disposition ledger. These files do not advance the window.
- `accepted.md`: user-owned conditions the sweep must not raise again. Read it and leave it unchanged.

## 1. Resolve the window

The end is now. The start is the later of seven days ago and the end of the newest `*-retro-sweep.md` or legacy `*-retrospective.md` report's window. A start or end the user gives overrides either.

**Done when** both bounds are ISO UTC timestamps.

## 2. Inventory units

A **unit** is a T3 thread with `createdBy: user`, including forks, together with
its subagent threads and sidechats. When the sweep spans linked machines or falls
back from `t3_thread_read` to SQLite, read
[multi-host and SQLite fallback inventory](MULTI_HOST.md) first; when Hermes
stores are available on a target host and included in the sweep, also read
[Hermes conversation inventory](HERMES.md). Run `t3_thread_list` with
`allProjects: true` and `includeSubagents: false`. Page until `updatedAt` falls
before the start.
Take units updated inside the window and the newest report's Deferred units.
Exclude the current thread. Defer units still preparing, queued, starting,
running, or waiting. Get project names and roots from `t3_project_list`.

`t3_thread_list` omits sidechats, so list the window's sidechats from T3's private store. This stopgap holds until T3 lists them:

```sh
sqlite3 -readonly ~/.t3/userdata/statev2.sqlite <<'SQL'
select t.thread_id, t.project_id,
  json_extract(t.payload_json, '$.lineage.parentThreadId') as parent,
  json_extract(t.payload_json, '$.forkedFrom.runId') as fork_run,
  (select count(*) from orchestration_v2_turn_item_positions p
   where p.thread_id = t.thread_id) as item_count
from orchestration_v2_projection_threads t
where t.deleted_at is null
  and json_extract(t.payload_json, '$.lineage.sideChat') = 1
  and t.updated_at >= '<start>'
  and t.updated_at <= '<end>';
SQL
```

Attach each sidechat to the unit holding its parent. When no in-window unit holds the parent, the parent and its sidechats form a new unit whose parent supplies context only, read up to `fork_run`. If the query fails, record unlisted sidechats as a coverage gap.

Each T3 project is one repo. Its worktrees already map to it. "No project" units form the global group. A unit's size is its thread's `itemCount` plus its sidechats' `item_count`, or only the sidechats' when the parent supplies context only. Batch each project's units: at most 8 units of size 50 or more, and at most 15 units in total, per batch. Pool projects with 3 or fewer units into one shared batch.

**Done when** every in-window unit sits in exactly one batch or in Deferred.

## 3. Review batches

Dispatch one worker per batch with your native subagent tool on your own model, each in a fresh context with its brief in the prompt. Start them all at once. When the host caps concurrency, start the rest as slots free. Brief each worker with:

- The absolute path of [the worker brief](WORKER.md) and [the base retrospective rubric](../../references/imported/retro/MAIN.md), to read first (plus [MULTI_HOST.md](MULTI_HOST.md) or [HERMES.md](HERMES.md) when the batch uses linked hosts, SQLite fallback, or Hermes stores).
- The window.
- Each project's name and `workspaceRoot`.
- Each unit's link, status, size, PR URLs, and sidechat thread ids, plus `fork_run` when the parent supplies context only (and host, `environmentId`, or store path when outside local T3).
- The text of `accepted.md`.

**Done when** every worker has returned findings and coverage, or its failure is recorded as a coverage gap.

## 4. Combine

Combine once, after every worker returns, because promotion needs every repo's findings.

1. **Dedupe all dispositions.** Split independently repaired mechanisms within bundled claims, then merge identical causes and fix targets across workers, including Already fixed and exclusions, preserving their evidence. Reconcile conflicting states against the current effective installation before counting or reporting them.
2. **Promote to Global.** Promote a finding whose fix target is global (a skill, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, T3, `mt`, or harness config), or whose cause shows up in two or more repos. One global fix replaces the repo copies.
3. **Recurrence.** Drop findings an `accepted.md` entry covers. Compare the rest with the newest three reports. Mark each `new`, `recurring` (raised before, still unfixed), or `regression` (fixed since, back again).
4. **Audit every promoted headline yourself.** For every finding promoted to a headline (at most 5 Global plus up to 3 `high` or `medium` headlines per repo) and every suppression, reopen each cited item via the active store route (recording a coverage gap if unavailable) and apply [the current-state check](../../references/internal/RETRO_CURRENT_STATE.md). Apply [encode lessons in structure](../../references/imported/principle-encode-lessons-in-structure/MAIN.md) to each proposed fix: inspect the actual target, drop duplicate prose rules already covered by existing guidance or ADRs, and keep one-off slips framed accurately. Reopen incomplete or conflicting proof, and put unresolved claims in coverage gaps.

Save the worker returns and a disposition ledger to `reports/<end as YYYY-MM-DDTHH-MM-SSZ>-retro-sweep-evidence.md`: one row per distinct cause with an ID, cause and fix target, incident outcome, subsequent repairs or decisions, state, current-state proof, and report ID or exclusion reason. Count `fixed` rows for Coverage. Keep superseded, accepted, and unverified causes separate. An open fix PR or a repair absent from the effective installation stays active with that qualification. Propose the remaining adoption work instead of reimplementing the repair.

**Done when** every candidate maps to one ledger row, every retained finding and fixed suppression has current-state proof, and every promoted headline is independently audited against its real fix target and open PRs.

## 5. Write the report

Write `reports/<end as YYYY-MM-DDTHH-MM-SSZ>-retro-sweep.md`. The template below is the whole report, written for a human deciding in five minutes. Order findings by severity. Keep at most 5 Global and 3 per repo in full, emitting repo sections only for repos with `high` or `medium` fixes (omit repos with none rather than padding with low-value headlines). Summarize lower-priority retained findings under each emitted section's **Minor** heading—and place `low`-only findings from omitted repos under the top-level `## Minor` section—with the remaining gap, subsequent-repair qualification, and a link to its ledger proof. Keep each field to one sentence and each quote under 15 words, with at most three quotes per finding. Use 0-based dense `t3_thread_read` positions (`@<position>`) and full end positions for ranges (`@12–15`), or the active store's citation format when reading outside T3.

```markdown
# Retro sweep: <end date>

Window: <start> to <end>

Coverage: <units> units across <repos> repos (<deep> deep, <skimmed> skimmed); <deferred> deferred; <fixed> causes already fixed; gaps: <what was unreadable, and sessions outside T3>.

Evidence: <companion file link containing worker returns and the disposition ledger>.

## Global

### G1. <remaining cause, as one sentence> (<severity>, <new|recurring|regression>)

Evidence: <thread link> @<0-based position>: "<short quote establishing the incident and intended behavior>"; at most three.
Since then: <incident outcome, later repairs or decisions, and their evidence>.
Remaining: <missing|unwired|partial>: <uncovered case, effective source and version, check time, and verification limit>.
Fix: <target>: <smallest structural change that covers the remaining case; separate immediate live remediation when active state needs repair>.

## <repo>

### <repo>-1. …

## Minor

- <repo or scope>: <remaining gap, subsequent-repair qualification, and ledger link>

## Out of scope

- <thread link>: <product bug, one line>

## Deferred

- <thread link> (<status>)
```

**Done when** the report fits in about 150 lines, every finding retains the subsequent-repair evidence and current remaining gap, its counts match the companion ledger, and `bun <skill-dir>/scripts/verify-report-citations.ts <report>` ([verify-report-citations.ts](scripts/verify-report-citations.ts)) exits `0` (following [MULTI_HOST.md](MULTI_HOST.md) or [HERMES.md](HERMES.md) when in scope). If any citation fails or a summary drops subsequent repairs or proposes an existing repair again, revise it before handback.

## 6. Hand back

Give the user the report path and the Global findings with their fixes, then each repo's headline findings (omitting repos with none), calling out any immediate live remediation separately from prevention. The user picks findings to act on and runs [learn](../learn/SKILL.md) on each one.
