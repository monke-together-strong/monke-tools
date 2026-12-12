# Distribute monke-tools as atomic release bundles

The executable and its agent guidance must agree on the available commands.
Each immutable Release bundle pairs the executable with the matching skills,
references, import recipes, and global instructions. A mutable catalog lets
the installer discover the latest release without changing published bundles.

Local and Release installs share one atomic `current` pointer. Switching the
pointer after staging keeps the command path stable and prevents a partially
copied install from becoming active. Local installs keep the source checkout
editable. Release updates stop if the user edited packaged guidance because
replacing the bundle would discard those edits.

## Considered options

Updating the executable alone could leave agents following obsolete instructions.
A separate Release PR for each tool update would delay distribution after a
qualifying push to `main`. To keep publication fast, PR checks run the full
test suite. The [release workflow](../../.github/workflows/publish.yml) runs
[mainline checks](../../.github/workflows/verify-mainline.yml) and verifies
the artifacts before publication.
