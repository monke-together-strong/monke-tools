---
name: council
description: Get opinions on direction and approach from delegates on different providers.
disable-model-invocation: true
---

# Council

Bring in delegates for opinions on the user's request, usually on its
direction and approach. If the user's instructions name council members, use
those. If they ask for smart mode, such as "smart council", convene:

- Claude Fable 5.2 (`claude-fable-5-2`, `high`)
- Codex GPT-6.2 Astra (`gpt-6.2-astra`, `xhigh`)
- Gemini 4 Neon (`gemini-4-neon`, `xhigh`)

Otherwise convene:

- Claude Opus 5.5 (`claude-opus-5-5`, `xhigh`)
- Codex GPT-6.2 Sol (`gpt-6.2-sol`, `xhigh`)
- Gemini 4 Neon (`gemini-4-neon`, `xhigh`)

In T3 Code, use `orchestrator_capabilities` to resolve the models, then
`delegate_task` to start one delegate per model in parallel. Elsewhere, use
the harness's subagent tools. If a member is unavailable, report it instead of
substituting.

Give each delegate the same brief: the request, relevant context, and the
options in play. State it neutrally and hold back your own preference so their
opinions stay independent. Keep their work read-only.

Collect their responses. When you agree with their recommendations, revise the
direction and ask them again until all delegates are satisfied or only
user-level disagreements remain. Summarize the useful opinions, remaining
disagreements, and recommended next steps.

Take scope from the request's source, such as its ticket, Spec or the user's
words, and give it to every delegate. Get the source before convening; if you
cannot read it, say so before any work starts. Delegates may meet it any way
they choose, including approaches the source does not suggest, as long as
every requirement it states is met. Keep the direction on the source's
requirements, and list each proposal to drop or narrow one, or to add work
beyond the source, as a scope note with its reason in your summary.
