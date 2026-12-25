---
name: council
description: Get opinions on direction and approach from delegates on different providers.
disable-model-invocation: true
---

# Council

Read the source of the request (ticket, Spec, or user message) before
convening. Report an inaccessible source before starting any work.

By default, ask each delegate what direction and approach they recommend
for the user's request. If the user specifies a different focus, use it.

Use the members the user names. Otherwise read the lineup with `mt models get council`,
or `mt models get council-smart` for smart mode (such as "smart council").
Each comma-separated entry names a member and its effort. Convene all of them.

In T3 Code, use `orchestrator_capabilities` to resolve the models, then
`delegate_task` to start one delegate per model in parallel. Elsewhere, use
the harness's subagent tools. If a member is unavailable, report it instead of
substituting.

Set each delegate's effort from the lineup, and give them all the same neutral
brief. Include the original ticket, Spec, or user message (or an accessible link), its requirements, relevant context,
and options. Keep their work read-only and withhold your preference.
Keep the direction focused on the source's requirements. Allow any approach
that meets them all.

Hold your recommendation until every member has answered. When one finishes while
others are still working, say only who has answered and who is pending.

Collect their responses. When you agree with their recommendations, revise the
direction and ask them again until all delegates are satisfied or only
user-level disagreements remain. Summarize the useful opinions, remaining
disagreements, and recommended next steps. Include a scope note and reason
for each proposal to drop or narrow a requirement or add work beyond the source.
