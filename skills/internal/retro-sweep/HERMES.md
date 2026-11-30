# Hermes conversation inventory

## Discover stores

Open every store strictly read-only (`sqlite3 -readonly` or `?mode=ro`) and leave sibling `.env`, `auth.json`, and `config.yaml` files unread. Check both host-native profiles and running containers on each target host:

- **Host-native profiles:** `~/.hermes/state.db` and `~/.hermes/profiles/*/state.db` (skip hidden directories).
- **Containerized instances:** Resolve each container's `HERMES_HOME` `state.db` and `profiles/*/state.db` to its backing host file path before deduplicating (so sidecars sharing one store are counted once without omitting separate stores under a shared mount), and query read-only via `docker exec` with the container's UID when host permissions block direct reads.
- Exclude unrelated accounts or tenants unless requested, and note exclusions in Coverage.

## Filter user conversations

Inspect the installed store's schema and distinct session sources before querying (column names, timestamp units, and channel names evolve across Hermes versions):

- Automated runs (scheduled jobs, oneshot runs, subagents, evals) still record their prompt as a user-role message. Filter to interactive human sources with in-window active user turns rather than relying on message role alone.
- Attach child subagent sessions to their parent unit, matching how T3 bundles subagent threads.
- Add each eligible parent session (with its attached child subagents) to the batch inventory alongside T3 units, grouped by owning repository or host under the same batch caps, and pass each unit's host, store path, and session ID in the worker brief.

## Citations and current-state checks

- Cite native Hermes evidence as `<host>/<store>:<session_id> @msg:<id>` and verify quoted messages directly against `state.db` before handback ([verify-report-citations.ts](scripts/verify-report-citations.ts) validates `t3-thread://v2/...` citations only).
- Apply the same rubric and [current-state check](../../references/internal/RETRO_CURRENT_STATE.md) to the owning repository, installed skill store, or live service scripts.
