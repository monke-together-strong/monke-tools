# Hermes conversation inventory

Load this reference when Hermes stores are available on a target host and included in the sweep.

## 1. Discover stores across host profiles and containers

On each target host, check both host-native profiles and running containers:

- **Host-native stores:** `~/.hermes/state.db` (default profile) and `~/.hermes/profiles/<name>/state.db` (skip hidden directories such as `.deleted`).
- **Containerized stores (multi-container safe):** Inspect running containers for `HERMES_HOME` and its mount backing path (`docker inspect`). Multiple containers in one stack (such as gateway and desktop sidecars) often bind-mount the same `HERMES_HOME` host directory, while other sidecars set `HERMES_HOME` without mounting `state.db`.
  1. Deduplicate containers by backing store path (host bind-mount source or volume + subpath) so shared mounts are inventoried once.
  2. Within each distinct `HERMES_HOME`, check both `$HERMES_HOME/state.db` and `$HERMES_HOME/profiles/*/state.db` (skipping containers where no `state.db` exists).
  3. When host filesystem permissions block direct read on a container-owned store, query read-only through one container that mounts it, using that container's matching UID (`docker exec -u <uid>:<gid> <container> ...`).
  4. Exclude other people's tenants unless explicitly requested, and note excluded tenants in Coverage.

## 2. Inventory user-participating conversations

Hermes timestamps (`sessions.started_at`, `sessions.last_activity_at`, `messages.timestamp`) are Unix epoch `REAL` seconds, not ISO strings. Automated `cron` and `oneshot` sessions also record their prompt as `role = 'user'`, so filter on both `sessions.source` and in-window active user messages:

```sql
SELECT
  s.id,
  s.source,
  s.title,
  s.started_at,
  MAX(m.timestamp) AS last_msg_at,
  COUNT(m.id) AS active_messages
FROM sessions s
JOIN messages m ON m.session_id = s.id AND m.active = 1
WHERE s.parent_session_id IS NULL
  AND s.source IN ('discord', 'telegram', 'cli', 'desktop', 'webui', 'tui', 'kanban')
  AND EXISTS (
    SELECT 1
    FROM messages u
    WHERE u.session_id = s.id
      AND u.active = 1
      AND u.role = 'user'
      AND u.timestamp >= <start_epoch>
      AND u.timestamp <= <end_epoch>
  )
GROUP BY s.id
ORDER BY last_msg_at DESC;
```

- Exclude unattended sources (`cron`, `subagent`, `oneshot`, `webhook`, `eval-*`) from top-level units so scheduled jobs and evals do not inflate coverage; adjust the interactive `s.source` list for any other human channels configured on that installation.
- Attach child `subagent` sessions (`sessions.parent_session_id = s.id`) to their parent unit, matching how T3 units bundle subagent threads.
- Open stores strictly read-only (`sqlite3 -readonly` or SQLite URI `?mode=ro`). Leave sibling `.env`, `auth.json`, and `config.yaml` files unread.

## 3. Citations and current-state checks

- Cite Hermes evidence by `<host>/<profile-or-stack>:<session_id> @msg:<messages.id>` (using `messages.id` from the read-only query). Because [verify-report-citations.ts](scripts/verify-report-citations.ts) validates `t3-thread://v2/...` citations only, verify quoted Hermes `messages.id` rows directly against `state.db` before handback.
- Apply the same rubric and [current-state check](../../references/internal/RETRO_CURRENT_STATE.md) to the owning repository, installed skill store, or live service scripts.
