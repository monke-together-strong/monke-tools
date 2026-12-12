# Declare repo skill import recipes

A repo publishes its selections, accepted Git pins, and invocation overrides
in `monke.yml`. A consumer can pin the publisher once and inherit those choices
while retaining its own per-skill overrides. Monke follows one level of
declared imports because recursive resolution would turn each publisher into
the root of an unbounded dependency graph.

Monke uses the upstream `skills` CLI for staging and security assessments.
Monke owns the installed layout because a recipe can also supply a reference.
Converting a reference's entry to `MAIN.md` without invocation metadata keeps supporting
files usable without exposing another invocable skill.

## Considered options

Our original import scripts tied maintenance to the monke-tools checkout
and required interactive selection. Runtime commands let other repos
maintain their own recipes and automate selection. A clone-local registry
would hide the accepted pins from consumers.

Committing generated guidance duplicated upstream history and inflated reviews.
Recording importer versions and content digests in each recipe would mix local
restore details with the maintainer's choices.

## Consequences

[Historical review](../skill-imports.md#review-repo-updates) rebuilds both
sides from older locks or repo recipes with the same current tooling. A
separate local Git repository holds the full comparison, including supporting
files and pin changes that leave content identical. Rebuilding both sides
compares accepted inputs consistently, though it cannot reproduce every
historical transformation. The cache bounds disk usage at the cost of
invalidating evicted reviews.
