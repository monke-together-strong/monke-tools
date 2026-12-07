# Keep personal skill imports in a machine-local registry

Amended by [ADR 0015](0015-declare-repo-skill-import-recipes.md). Bundled import
recipes are now monke-tools' Repo import recipes in `monke.yml`.

Installation also updates a retained source at the bundled pin. It applies
monke-tools' Import kind changes and, unless the registry narrowed that source's
selection, adds newly declared skills and references. At another pin, it only
converts retained skills that monke-tools made references.

monke-tools' own guidance links to the references its Repo import recipes
declare. When no retained recipe supplies one, the registry links the install's
copy instead of adding the reference to a recipe, so a narrowed, repinned, or
removed source cannot break those reference links. A reference that a retained
recipe supplies keeps the registry's copy. Imported skills get no such fallback,
because linking one would publish a skill the registry deselected.

Personal and private guidance, including course-provided skills, must be usable
without adding its content or import recipes to the public monke-tools
repository. `mt skills add` registers these imports in a machine-local Skill
registry using the existing recipe format and distribution mechanism. The
machine-local registry replaces the source-only import boundary in
[ADR 0002](./0002-import-skills-through-skills-cli-wrapper.md) without creating
a separate category of external-repository skills.

The registry starts with monke-tools' imports and owns its recipes and invocation
overrides independently. These imports originally came from the repository's
`skills.lock.json`. `mt skills update` refreshes registered sources. `mt update`
updates the tool and its bundled guidance without replaying personal installers.

Getting skills and distributing them are separate choices. A source may come
through Git, an existing local link, or a saved installer command. A command-only
import does not require a repository checkout. Commands retain their working
directory and Skill source folder, with a managed working directory under
`$MONKE_HOME/skill-sources/<name>` when none is supplied. Credentials come from
the command's environment. An installer may write several agent-specific folders,
but Monke selects one collection and exposes it through the existing Skill
projections selected by the user's Skill install preference.

Linked and command-installed skills retain source links so edits through an
installed skill reach the original collection. Git imports remain managed
snapshots. Model invocation overrides belong to the recipe. A source-wide default
applies to future skills, and a per-skill override takes precedence. Refreshes
reapply those choices to Claude and Codex metadata. Instruction edits follow the
source's overwrite behavior. They do not receive the persistence guarantee of
invocation overrides.

One Skill update review compares the imported collection, supporting files, and
lock before and after the update. Source provenance remains part of that review.
A newer Git commit with an unchanged Guidance digest is a valid lock-only
comparison. Command imports compare the current editable content before running
the installer. Plain linked imports compare against the last accepted snapshot.
An installer recipe is replayable, but it does not provide the immutable source
pin used for reproducible Git imports.

## Considered options

- Extending only the public recipe store would require private recipes and
  guidance to enter the team's repository or release lifecycle.
- Letting each upstream installer own global distribution would bypass Monke's
  target preferences, invocation overrides, and unified update review.
- Copying linked source content into independent global stores would break the
  editing relationship between an installed skill and its original collection.
