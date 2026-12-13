---
name: dependency-security
description: Fix repository dependency-audit failures owner-first. Use when a repository security audit or CI audit reports vulnerable packages.
---

# Repository security audit

## 1. Map every finding

Run the exact failing audit, using structured output when useful. For every
advisory, identify the installed and patched versions, dependency paths, nearest
direct owner, latest owner version, accepted child range, and any release-age or
trust policy holding the patch back. Map each finding to an owner upgrade,
compatible child refresh, upstream-blocked override, or unavailable fix.

## 2. Remediate owner-first

Apply one remediation level at a time and rerun the audit after each step.

1. Upgrade the owner and any version-coupled peers.
2. Refresh the vulnerable child when the owner's range accepts the patch.
3. Add a parent-scoped override only when the latest owner pins or excludes it.

Treat automated audit repair as discovery. Inspect its diff and replace global
overrides with the highest available level. Each remaining override must name
the parent and exact patched child, pass compatibility checks, and record the
upstream pin plus its removal condition.

Resolve each finding at the highest available level.

## 3. Preserve audit policy

Release-age exclusions, trust bypasses, ignored advisories, and reduced severity
are policy changes. Keep final policy unchanged unless the user explicitly
approves an exception. If policy blocks a patch, present the tradeoff between
waiting, a narrow exception, and a documented parent-scoped override. Restore
temporary policy edits and check the final diff for unapproved bypasses.

## 4. Verify and report

Regenerate checked artifacts, then run a frozen install, the full audit,
dependency-path inspection, relevant formatting, lint, type, and build checks,
tests, and a diff check. If an owner upgrade breaks compatibility, isolate the
package and retain the smallest secure version set.

Report owner upgrades, refreshed children, overrides and removal conditions,
policy changes, verification, and unresolved upstream gaps. Explain every
non-lockfile change. Confirm the install is reproducible and the full audit,
original failing command, and compatibility checks pass.
