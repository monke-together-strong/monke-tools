# Hermes run inventory

## Discover every store

Build the expected profile list from these sources before checking files.

- Fleet or deployment bindings, including native services running as another account. Run the fleet projection on the machine that owns the deployment. For fleets exposing the following CLI, select only host and profile bindings.

  ```sh
  bun cli.ts fleet projection | jq -r '
    .installations[] | (.remote.host // "local") as $host |
    .profiles[] | select(.runtime == "hermes") |
    [$host, .consumer, .home, .runtimeHome] | @tsv'
  ```

  Resolve local paths on that machine. Follow remote bindings even when the login account has no Hermes home. Use the installation's documented runtime user and read-only access route.
- Native service homes, `~/.hermes` and its `profiles/*` homes. Read only the home binding from service metadata.
- Container homes and their profiles. Map each runtime path to its backing host file, using `docker exec` with the container UID if needed. Deduplicate by host and backing file across access routes, keeping all profile aliases.

Stay within authorized accounts and tenants. Record exclusions. Leave credentials, environment dumps and sibling configuration files unread.

## Inventory the window

Run [hermes-inventory.ts](scripts/hermes-inventory.ts) once per host and access route, passing every expected home, including missing ones. Keep the output private. The script also runs from stdin on a remote host via `bun -`.

```sh
bun <skill-dir>/scripts/hermes-inventory.ts <start-UTC> <end-UTC> <home> [<home> ...]
```

Each JSON line gives a store and its records or an error. Exit 1 means partial coverage. Check the schema, timestamp units and retention on each store. If Bun is unavailable or the schema differs, adapt the queries using read-only SQLite with the same selection.

- From `state.db`, include every session started, active, ended or with **any** message in the window. Keep all sources, including one-shots, cron, evals, probes, children and unfamiliar sources. A session can have zero messages. An unset end time alone does not prove it is running.
- From `cron/executions.db`, include every execution claimed, started or finished in the window. Reconcile scheduler records with sessions using run IDs or verified job and timing evidence. Attach matching records to the same unit. Keep unmatched records, including script-only runs, missed starts and suppressions. Inspect retained job outputs and runner receipts when transcripts are absent. Check for history that rotated inside the window.
- From each home's `pending/`, include every memory or skill change staged before the end. Make one unit per profile and count each proposal as an item. Mark a proposal skipped only when an earlier evidence file shows its lesson is still in effect, superseded or accepted. Records name no session, so search tool results for the ID, then messages near `created_at`. Check whether the lesson already holds, needs a home in a skill or standing instructions, or is out of date. Return each as a finding or an exclusion, and mark its source unverified when you cannot find one. Leave every proposal unanswered.

Give workers the host, access route, store, source, record IDs, message counts and related job IDs. Account for each profile and store, including zero counts. Missing, unreadable or truncated history needs a coverage gap with the affected interval and available fallback evidence.

## Verify evidence

Cite `<host>/<store>:<session_id> @msg:<id>`, the session ID alone for a session without messages, `<host>/<store> @execution:<id>`, or `<host>/<store> @pending:<subsystem>/<id>`. Reopen each cited record directly before handback. [verify-report-citations.ts](scripts/verify-report-citations.ts) checks T3 only.
