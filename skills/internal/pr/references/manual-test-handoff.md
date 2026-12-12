# Manual-test handoff

Start the app from the PR worktree using its documented command. Verify the
changed route or endpoint responds. Leave the app running for the handoff.
If the target is unavailable, report why. [Choose the evidence](../SKILL.md#choose-the-evidence)
still governs required proof.

Exercise each step and confirm its expected result before sharing. In the
final reply, give minimal, reproducible steps covering the change. Include
actions, expected results, direct UI links or copyable API requests, and any
fixture or access setup. For file edits, include the backing path.

```markdown
## Manual Testing

- Open [Selected-file reveal](http://localhost:4312/f/fixture/index.md).
  Follow **Relative Target**. Its folder opens and the selected file scrolls into view.
- Open [Live Markdown update](http://localhost:4312/f/fixture/fresh-view.md).
  Edit the fixture's `fresh-view.md` file. The open page updates.
```
