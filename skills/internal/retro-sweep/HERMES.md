# Hermes conversation inventory

Load this reference when Hermes stores are available on a target host and included in the sweep.

## Discover stores

Check both host-native profiles and running containers on each target host:

- **Host-native profiles:** `~/.hermes/state.db` and `~/.hermes/profiles/*/state.db` (skip hidden directories).
- **Containerized instances (multi-container safe):** Inspect running containers for `HERMES_HOME` and its backing mount (`docker inspect`). Deduplicate by backing mount path so sidecars sharing one store are counted once, skip sidecars without a `state.db`, and check both `$HERMES_HOME/state.db` and nested `$HERMES_HOME/profiles/*/state.db`. When host permissions block direct read, query read-only through one mounting container using its matching UID (`docker exec`).
- Exclude other people's tenants unless explicitly requested, and note excluded tenants in Coverage.

## Filter user conversations

Inspect the installed store's schema and distinct session sources before querying (column names, timestamp units, and channel names evolve across Hermes versions):

- Automated runs (scheduled jobs, oneshot runs, subagents, evals) still record their prompt as a user-role message. Filter to interactive human sources with in-window active user turns rather than relying on message role alone.
- Attach child subagent sessions to their parent unit, matching how T3 bundles subagent threads.
- Open every store strictly read-only (`sqlite3 -readonly` or `?mode=ro`) and leave sibling `.env`, `auth.json`, and `config.yaml` files unread.

## Citations and current-state checks

- Cite Hermes evidence as `<host>/<store>:<session_id> @msg:<id>` and verify quoted messages directly against `state.db` before handback ([verify-report-citations.ts](scripts/verify-report-citations.ts) validates `t3-thread://v2/...` citations only).
- Apply the same rubric and [current-state check](../../references/internal/RETRO_CURRENT_STATE.md) to the owning repository, installed skill store, or live service scripts.
