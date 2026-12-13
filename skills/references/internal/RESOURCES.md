# Resource commands

Run these commands from a Source checkout or a Session worktree.

1. Before starting infrastructure, run `mt setup` to write dependency paths and deterministic values.
2. Start any infrastructure required by the resource modules.
3. Run `mt resources acquire` to reuse saved allocations and acquire missing ones.
4. Access Resource command outputs through `mt resources exec -- <command> [args...]`.
   They override matching environment variables. Keep the command in the
   foreground to protect allocations throughout use.
5. Run `mt resources release` after use. Release preserves the checkout
   and infrastructure. Legacy cleanup can stop infrastructure.

When adding an allocation, define its module in
[resource configuration](../../internal/monke-config/references/monke-yml.md#resources).

After a partial acquisition or any release failure, fix the cause and rerun
the same command.
Keep recorded release modules available until release succeeds.

Release legacy allocations with the old scripts present before migrating to
named exports. Their recorded cleanup command receives Resource command outputs
as the JSON object `MONKE_RESOURCE_OUTPUTS`.
