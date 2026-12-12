# Project harness-compatible skills into agent roots

Monke installs shared guidance directly into the user's selected Agent skill
roots so each repo can use it without separate loading instructions. Each
harness needs a layout it can discover and only the skills it can run.

## Target selection

Global monke config stores the Skill install preference so later installs
refresh the same targets. Monke resolves built-in roots at install time and
stores a custom root as an absolute path. The Local tool install's manifest
records the Installed source checkout separately so switching installs
preserves the user's target selection.

## Skill projections

Source folders determine harness scope. Codex, Cursor, and custom targets
get a `monke-tools` directory with links to the `internal`, `imported`, and
`references` folders that exist in the source tree. Monke links the `codex`
folder only for Codex. Edits to linked sources reach the harness directly.
Refresh imported copies to pick up source changes.

Claude and Antigravity need a flat layout because they do not discover
nested skills. Each shared skill gets a link directly in the Agent skill root.
Supporting links beside the root let relative paths resolve across folders
without exposing references as standalone skills.

Manifests track the links Monke owns, including the supporting links outside
flat roots. Tracking owned links lets Monke refresh or remove its links when
targets change and leave unrelated entries alone. Reconciliation reports
failures across targets so users can identify a partial install.

## Considered options

- Per-skill harness metadata adds metadata maintenance when folder membership is the simpler source of truth for the initial Codex-only use case.
- We originally linked the whole Skill source tree into each namespace. We replaced that link because it exposed `skills/codex` to Cursor and custom targets.
- Generated projection trees under the Monke home add another persistent location without improving source liveness or ownership safety.
