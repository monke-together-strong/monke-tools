# Keep personal skill imports in a machine-local registry

Personal skills can include private material. A registry in Monke home keeps
their recipes and invocation overrides out of the public repository. Separating
source ownership from [agent installation](0008-project-harness-compatible-skills-into-agent-roots.md)
lets users choose where to expose a collection regardless of which installer
supplied it. Tool updates leave personal installers alone because those
commands can change files outside the registry.

Creation and adoption give unregistered skills one editable source in Monke
home. Linked imports keep their external owner so edits reach the original
collection. Git imports use pinned snapshots. Recipes preserve invocation
overrides across refreshes even when an installer replaces local edits.

## Consequences

The global registry starts with [Monke's repo imports](0015-declare-repo-skill-import-recipes.md).
At the same pin, a retained Git source follows changes of import kind and
accepts additions unless the user narrowed the selection. At a different pin,
Monke converts only retained skills that became references, using the user's
pinned content.

If the registry lacks a reference that Monke ships, a link to the bundled
copy keeps Monke's own guidance usable without changing the user's recipe.
The same fallback for an invocable skill would restore a skill the user removed.

## Considered options

Keeping the only editable copy in one agent's skill folder would let that
agent's cleanup remove the source for every other agent. Copying it separately
to each agent would let edits diverge.
