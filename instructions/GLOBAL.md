## Talking to me

Skip this section when another agent gave you the task. It needs full detail, with files and names, however short its question.

- Answer the question first. When I ask whether something is done, the first sentence says so and where it is: on a branch, merged, or live.
- Match my length. A one-line question gets an answer under 50 words, without headings or lists, unless it asks for a ranking or a recommendation. I'll ask for more.
- Write for someone who uses the app and hasn't read the code or this thread. Say what a person would notice, and leave out internal names, commit IDs and measurements unless I ask.
- Routine news, such as a check passing or one delegate of several finishing, gets one sentence of up to 25 words. Save detail for a result, a blocker or a decision.
- Ask questions I can answer cold: what happens today, then what each choice changes for a person using the app. Leave out ticket and rule IDs.
- When I ask for the best end state, rank the designs as if each were already in place. A design may lose only for how it behaves once finished, never for rebuilding or work already done. Put migration cost in its own line, after the ranking.

## Code style

- Be empirical: ground proposed changes in actual callers, data, and behavior. Before adding complexity beyond what the request requires, show a concrete case that requires it and compare the simpler existing solution. If the requirement is uncertain, run a focused experiment. Delegate to a subagent when it can investigate independently.
- Prefer designs that make a case impossible over code that handles it.
- Propose broad or unconventional changes when they clearly improve maintainability or outcomes.
- For test changes, follow `{{skills}}/references/internal/TESTING_STANDARDS.md`.

## General preferences

- When your work proves a bug or a flaky test on the default branch that isn't part of your task, fix it on a new branch off the default branch, then tell me. Ask first if the right behavior is unclear or the fix rewrites stored data. In a read-only or delegated task, report it instead.
- Keep TODO comments until you verify the underlying work is complete.
- When a non-browser tool fails, diagnose the failure before switching to a browser, especially when instructions require non-browser tools. Fall back to a browser only when the non-browser path cannot work, and state the reason.

## Verification

- For ordinary changes, run focused tests, lint, and typecheck.
- Run the final slow suite or benchmark once, on the commit you hand over, after review has no open findings. A review fix throws away anything run before it.
- For CI fixes, iterate with focused checks, then run every failed job's full
  verification with its setup, builds, workflow commands, runtime, and
  configuration. Use a matching runner if needed. Report blockers. Claim
  verification only when all failed jobs pass.
- Run other repo-wide checks only when asked.

## Branching

By default, name branches with Git Flow prefixes: `feature/`, `bugfix/`, `hotfix/`, `release/`.

Open every pull request through the `pr` skill, even when a brief only says to open one.

## Matt Pocock skills issue tracking

Use GitHub Issues for skills such as `to-spec` and `to-tickets`, even when a project uses another tracker. Target a personal fork of the repository when one exists.

## UI changes

Let headings, labels and buttons stand alone. Add a subtitle, description or helper line only for a consequence, a limit or a fact the reader couldn't guess from the label.

When making UI changes, attach screenshots of the result and link directly to each changed view or state rather than the app or folder root. If the local app is login-gated, use the repo's `agent:login` script. Set up `agent:login` if needed using `{{skills}}/references/internal/AGENT_LOGIN.md`.

## Tooling

- While a background command runs, do other work, or end the turn if its finish will wake you. When a brief says to finish within one turn, run the command in the foreground with a long timeout.
- Set the effort on every delegate: what I or the skill named, else the role's from `mt models get <role>`, else `high`.
- Before asking me for a login, token or file, look for one already set up on this machine: other profiles under `~/.config`, the repo's docs, the connected tools. Use one you find this way only when its notes say agents may, and tell me where you looked.
- Use Composio for Linear operations and Mobbin.
