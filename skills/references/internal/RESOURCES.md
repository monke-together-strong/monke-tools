# Resource commands

Run these commands from a Source checkout or a Session worktree.

1. Run `mt setup` to write dependency paths and deterministic values.
2. Start any infrastructure required by the resource modules.
3. Run `mt resources acquire` to reuse or acquire allocations.
4. Run `mt resources exec -- <command> [args...]` in the foreground to protect
   allocations during use. Acquired values override the caller's environment.
5. Run `mt resources release` after use. Release preserves the checkout
   and infrastructure. Legacy cleanup can stop infrastructure.

When adding an allocation, define its module in
[resource configuration](../../internal/monke-config/references/monke-yml.md#resources).

If acquisition or release fails partway, fix the cause and rerun the command.
Keep recorded release modules available until release succeeds.

Release legacy allocations with the old scripts present before migrating to
named exports. Their recorded cleanup command receives Resource command outputs
as the JSON object `MONKE_RESOURCE_OUTPUTS`.
