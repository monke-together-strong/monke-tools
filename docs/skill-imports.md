# Maintain imported guidance

[Publish repo imports](../skills/internal/monke-skills/SKILL.md#publish-repo-imports)
to share committed upstream guidance through `monke.yml`. For personal or
project installs, use [Monke skills](../skills/internal/monke-skills/SKILL.md).

## Edit and restore a repo collection

Edit the [import recipes](../skills/internal/monke-config/references/monke-yml.md#imported-guidance)
in `monke.yml`. Define YAML anchors used by other sections outside `skills`
so replacing the recipes preserves those aliases.

For a subpath and a branch containing `/`, put the branch in the URL fragment.
For example, `https://github.com/owner/repo/course#feature/topic` selects
`course` at `feature/topic`.

[Pin new sources](#review-repo-updates) before restoring. Save edits to
generated files first. Restore can overwrite them and prune undeclared files.
After cloning or changing pinned recipes, run `mt skills restore --repo`.

## Review repo updates

Check [where updates send guidance and which files to commit](../skills/internal/monke-skills/SKILL.md#policies-and-updates)
before running `mt skills update --repo`.
The command pins new sources and can advance existing pins without changing
selected files.

If any source fails, pruning waits for a successful restore or update.
If the viewer fails, reopen the comparison with the printed `mt diff` command.

In `monke-tools`, use `vpr skills:review <base> [head]` to compare committed
versions. Current tooling may produce different files than the original
release. Run `vpr skills:review clear` to delete
local comparisons. Deletion or eviction can break saved reopen commands.
The [viewer controls shared link retention](adr/0011-separate-diff-comparison-selection-from-viewer-delivery.md).

## Review updates from linked checkouts

[Global and project updates](../skills/internal/monke-skills/SKILL.md#policies-and-updates)
show linked repo changes alongside installed guidance. If saving the comparison
fails, retry to compare against the original recipes and guidance.

In saved installer commands for an already-linked repo, use
`mt skills restore --repo`. The outer update already advances the pins and
holds the update lock.

## Distribute the collection

Consumer per-skill overrides take precedence over publisher overrides.
See [which imports consumers inherit](adr/0015-declare-repo-skill-import-recipes.md)
and [how Monke handles bundled imports](adr/0013-keep-personal-skill-imports-in-a-machine-local-registry.md).
