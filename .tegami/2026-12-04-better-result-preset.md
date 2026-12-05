---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

### Add better-result framework preset

A package that depends on `better-result` now gets two rules at `"error"`:

- `better-result/no-plain-result-error` rejects plain objects, arrays, literals, template literals, and built-in errors passed to `Result.err` or `new Err`. Inline `catch` handlers in `Result.try` and `Result.tryPromise` cannot return those values either.
- `better-result/no-tagged-error-outside-errors-file` rejects a `class X extends TaggedError("X")<Props> {}` declared outside `errors.ts`, a `<module>.errors.ts` file, or a test file.

The preset also disables `unicorn/throw-new-error`, which flags `class X extends TaggedError("X")<Props> {}` as missing `new`. Remove any local override that turned it off for error files.

When you upgrade, replace each flagged error with a `TaggedError` instance and move `TaggedError` classes into an errors file. To defer either migration, set its rule to `"off"` in `rules`.
