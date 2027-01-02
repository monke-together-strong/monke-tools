# Multi-host and SQLite fallback inventory

## Linked machines

1. Run `t3_environment_links` to list reachable machines and their `environmentId` values.
2. Inventory local T3 and each reachable host by passing its `environmentId` to `t3_thread_list` and `t3_project_list`, and run the read-only sidechat lookup on each reachable host. Record unreachable hosts or unreadable stores as coverage gaps. Discover [Hermes stores](HERMES.md) independently of T3 availability.
3. For [registered sources](SOURCES.md), collect one inventory per host, including the coordinator. Use the linked environment's own read-only execution route. If only T3 tools are available, use a scoped delegate with that `target.environmentId` for discovery, then for selected work. Give it the applicable source rules, stable host alias and interval. Return only the private inventory metadata or redacted observations. An environment link alone never authorizes history access. Record unavailable hosts and missing execution routes.
4. Pass every reachable host into [the current-state check](../../references/internal/RETRO_CURRENT_STATE.md) so Global and harness checks cover all linked machines.

## SQLite fallback coordinates

When reading `~/.t3/userdata/statev2.sqlite` directly in read-only mode, project each thread's items to 0-based dense positions matching `t3_thread_read` (ordering by `ordinal` with `ROW_NUMBER() OVER (ORDER BY ordinal) - 1`). Cite the 0-based dense position (such as `@12`), never raw sparse SQLite ordinals (such as `@1000005`).

## Multi-host citation verification

When running [verify-report-citations.ts](scripts/verify-report-citations.ts) on a cross-machine report, pass `--ssh <envId>=<host>` (or `--db <envId>=<statev2.sqlite>`) for every linked environment cited in the report.
