# Checkout resources

Part of the [domain glossary](../../GLOSSARY.md).

## Language

**Checkout resource**: A deterministic value or acquired allocation owned by one **Source checkout** or **Session worktree**.

**Resource value**: A configured, deterministic value retained for its owning checkout.

**Resource command**: A repo-defined provider that acquires a checkout's allocation and can release it.

**Resource command output**: A named value returned by resource acquisition and retained until release.

**Cleanup command**: A repo-defined operation for **Session** infrastructure teardown.

## Relationships

- Resources are independent across the worktrees in a **Session**.
- Releasing an allocation ends its ownership obligation. Release preserves the checkout and its deterministic values.
- During normal **Session removal**, each repo releases its own resources before running its **Cleanup command**.
