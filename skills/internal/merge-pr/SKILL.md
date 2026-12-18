---
name: merge-pr
description: Merge a GitHub PR after an explicit "merge" request.
---

# Merge PR

A direct "merge this PR" or "merge PR #123" is approval.

## Checklist

1. Resolve the PR using the explicit number or URL when given, or `gh pr view` otherwise. Ask if no single PR resolves. Read its URL and `headRefOid` with `gh pr view <number> --json url,headRefOid`.
2. Check `mt prs list`. Leave tracked PRs with the poller unless a coordinator
   will run post-merge itself. In that case, save the thread and checkout, and
   run `mt prs untrack <url>` before merging.
3. Squash-merge with `gh pr merge <number> --squash --match-head-commit <sha>`.
   Use the head shepherding verified when available. Otherwise use `headRefOid`.
   Confirm `gh pr view <number> --json state` reports `MERGED`. If the merge
   fails or remains pending, restore any tracking you removed with
   `mt prs track <url> --thread <id> --checkout <path>`. If the head moved,
   repeat shepherding when it preceded the merge.
4. For a tracked merge, leave post-merge to the next poll. Settle this thread
   when no other work or questions remain. For an untracked merge, run
   [post-merge](../post-merge/SKILL.md) after confirmation.

Report the PR URL, merge method, and who owns post-merge.
