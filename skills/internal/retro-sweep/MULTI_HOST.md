# Multi-host and SQLite fallback inventory

Load this reference when a sweep spans linked T3 machines or reads T3's SQLite store directly because `t3_thread_read` is unavailable.

## Linked machines

1. Run `t3_environment_links` to list reachable machines and their `environmentId` values.
2. Inventory each reachable host by passing its `environmentId` to `t3_thread_list` and `t3_project_list`, and record unreachable hosts as a coverage gap.
3. Pass every reachable host into [the current-state check](../../references/internal/RETRO_CURRENT_STATE.md) so Global and harness checks cover all linked machines.

## SQLite fallback coordinates

When reading `~/.t3/userdata/statev2.sqlite` directly in read-only mode, map turn items to the 0-based dense positions `t3_thread_read` uses:

```sql
SELECT
  ROW_NUMBER() OVER (ORDER BY p.ordinal) - 1 AS position,
  i.type,
  i.updated_at,
  i.payload_json
FROM orchestration_v2_turn_item_positions p
JOIN orchestration_v2_projection_turn_items i USING (turn_item_id)
WHERE p.thread_id = '<thread-id>'
ORDER BY p.ordinal;
```

Always cite the 0-based dense `position` (such as `@12`), never raw sparse `orchestration_v2_turn_item_positions.ordinal` values (such as `@1000005`).

## Multi-host citation verification

When running [verify-report-citations.ts](scripts/verify-report-citations.ts) on a cross-machine report, pass `--ssh <envId>=<host>` (or `--db <envId>=<statev2.sqlite>`) for every linked environment cited in the report so every host's quotes and dense positions are verified.
