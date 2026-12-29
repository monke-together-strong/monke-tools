---
name: pr
description: Create or edit a PR, push follow-up changes to an open PR, or brief a delegate for any of these tasks.
---

# PR

## Brief a delegate

Name this skill in the brief, pass facts instead of drafted sections, and allow subagents for code review, documentation review, and drafting.

## Prepare the branch

Rebase onto the existing PR base, specified base, or repository default before analyzing or verifying. Exclude exploration artifacts, including `docs/research/` and `docs/explorations/`, unless requested.

- **Changed tests.** When a PR adds or modifies tests, verify them against [testing standards](../../references/internal/TESTING_STANDARDS.md). When browser specs change, include a per-layer test delta and a one-line justification for any new browser E2E test in the PR body. For dedicated test cleanups, deletions, or consolidations, run [test audit](../test-audit/SKILL.md) in cleanup mode.
- **Code review.** Before opening a PR that changes behavior, including agent guidance, run [code review](../code-review/SKILL.md) against the PR base and requirements, then follow [Review fixes](../../references/internal/REVIEW_FIXES.md). Skip it only if someone who didn't write the code has reviewed it and nothing but rebases and small cleanups changed since. When subagents are barred, open the PR and report the code as unreviewed.
- **Documentation review.** Run [`doc-blocks.ts`](../documentation-standards/scripts/doc-blocks.ts) against the PR base and complete the [documentation review](../../references/internal/DOC_REVIEW.md) before verification and publishing. Repeat both on follow-up edits to docs, comments, or user-facing messages before pushing. Report findings and outcomes only in the final chat response.

## Load PR requirements

Read root `PR.md` when present, or `$(mt home)/instructions/PR.md` when available. Use the repository PR template from the default branch, or [default template](references/default-pr-template.md). Fit facts requested by a brief or another skill within this skill's rules, and report anything omitted. Link the source issue or Spec and state material risks, including rollback limits.

## Choose the explanation

Open with one or two sentences on the problem. In that opening, summarize
bug reports and feature requests instead of quoting their prose.
If a specific system input (text or a payload the code parses, routes, or
rejects) prompted the change, quote it next. Redact secrets and personal
data and keep the rest verbatim.
State what the system should do with that input.
Show the result separately. Refer back to the input instead of repeating it.

Give each later point a short paragraph. Aim for under 200 words of prose,
excluding quotes. Expand only for a concrete review decision or required template field.

- **Path-change test.** Did behavior change along a path (control flow, error handling, state transitions, component interactions, schemas, or key data structures)? Show before and after with [show-me](../../imported/show-me/SKILL.md).
  - Trace concrete examples from trigger to outcome. Show where paths split and which steps stay the same. Show the state just before the decision and why the system makes that check.
  - At the step that changes, work through both rules with the same example. Show the values on both sides of each check or calculation and why the result follows. Compare the same outcome in the same units. Convert percentages back to quantities when needed, as in `25% of 8 seats = 2 seats`.
  - When timing matters, interleave user actions and system responses in order. For a remaining race, say what can still happen between which two steps.
  - When systems disagree, distinguish what happened in each. If a save fails, explain which changes roll back and which already took effect.
  - Use prose for resulting behavior only when no path changed, such as a rename or configuration value.
- **Contract changes.** Show code blocks of what a consumer writes for public API or configuration contract changes.
- Describe only the final implementation. Keep investigation history and review bookkeeping in work records. Keep each fact in one place and cut prose that repeats the diff or visuals. Apply [technical-writing](../../imported/technical-writing/SKILL.md) to the title and body.

## Choose the evidence

Reuse verification that still covers the change, or run the smallest relevant checks. Report verification only when it adds information beyond routine CI: a decisive behavior result, a meaningful benchmark, or a material limitation. Keep test counts, repeated runs, and routine lint, format, typecheck, and test output in work records unless required or unexpected.

- **Motivating case.** If a real input, reproduction, or incident prompted the change, say whether each reported check ran that case or a stand-in. Identify each stand-in by test, fixture, or scenario step and explain how it differs.
- **Performance claims.** Vet and report any benchmark, speedup, or regression with [benchmark-checklist](../../references/imported/benchmark-checklist/MAIN.md). Keep the PR body to one primary result and put full run logs or traces in a linked artifact or note.
- **Locally runnable UI or API.** Prepare a [manual-test handoff](references/manual-test-handoff.md) for the final chat response.
- **Frontend-visible work.** Attach an expanded screenshot for each changed view or state, or a [video](references/browser-video-proof.md) when motion, timing, or a workflow carries the claim. Inspect final assets with [proof asset review](references/proof-asset-review.md) and upload with `$github-media-upload`. Caption each screenshot with the behavior shown, pair labeled before-and-after comparisons, group shots by claim, number workflow states, and pick side-by-side or stacked layout for readability.
- **Deployment-dependent work.** Add extra verification using [post-merge contract](../post-merge/SKILL.md#load-the-contracts).

## Draft the title and body

Use the writer model (`mt models get writer`). Draft directly when you already run on its first available model or subagents are barred. Otherwise spawn a writer subagent with the diff against base, PR requirements, facts (source issue or Spec, any motivating system input (as received) or scenario with the values and rules each version used, risks, evidence, and media), and pointers to [Choose the explanation](#choose-the-explanation) and [Choose the evidence](#choose-the-evidence), returning the draft without publishing.

Verify every claim, calculation, and unit against the diff and evidence. Trace missing inputs to the code or a test before publishing. Send unsupported claims back to the writer with corrections and verify the revision the same way.

## Publish and verify

Open a ready PR after required checks and media review. Use draft only when requested. In T3 Code, publish through `mt prs create` so post-merge tracking registers:

```sh
mt prs create --thread <owning-thread-id> --checkout <PR-checkout> -- \
  --base <base> --head <branch> --title <title> --body-file <body-file>
```

If creation fails, check whether the PR already exists before retrying. Run the reported `mt prs track` command when only registration fails. Outside T3 Code, use `gh pr create`. Update existing PRs with `gh pr edit`. If the user asks CodeRabbit to ignore the PR, post `@coderabbitai ignore` as a PR comment.

Verify the published title, body, and attachments, then report the URL and any manual-test handoff.
