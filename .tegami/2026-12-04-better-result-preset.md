---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

### Add better-result framework preset

A package that depends on `better-result` now gets `better-result/no-plain-result-error` at `"error"`. The rule rejects plain objects, arrays, literals, template literals, and built-in errors passed to `Result.err` or `new Err`. Inline `catch` handlers in `Result.try` and `Result.tryPromise` cannot return those values either. The preset also disables `unicorn/throw-new-error`, which flags `class X extends TaggedError("X")<Props> {}` as missing `new`.

When you upgrade, replace each flagged error with a `TaggedError` instance. To defer the migration, set `"better-result/no-plain-result-error": "off"` in `rules`.
