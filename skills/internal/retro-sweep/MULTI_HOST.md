# Multi-host and SQLite fallback inventory

Load this reference when a sweep spans linked T3 machines or reads T3's SQLite store directly because `t3_thread_read` is unavailable.

## Linked machines

1. Run `t3_environment_links` to list reachable machines and their `environmentId` values.
2. Inventory each reachable host by passing its `environmentId` to `t3_thread_list` and `t3_project_list`, and run the read-only sidechat lookup on each reachable host. Record unreachable hosts or unreadable sidechat stores as coverage gaps.
3. Pass every reachable host into [the current-state check](../../references/internal/RETRO_CURRENT_STATE.md) so Global and harness checks cover all linked machines.

## SQLite fallback coordinates

When reading `~/.t3/userdata/statev2.sqlite` directly in read-only mode, project each thread's items to 0-based dense positions matching `t3_thread_read` (ordering by `ordinal` with `ROW_NUMBER() OVER (ORDER BY ordinal) - 1`). Cite the 0-based dense position (such as `@12`), never raw sparse SQLite ordinals (such as `@1000005`).

## Multi-host citation verification

When running [verify-report-citations.ts](scripts/verify-report-citations.ts) on a cross-machine report, pass `--ssh <envId>=<host>` (or `--db <envId>=<statev2.sqlite>`) for every linked environment cited in the report.
