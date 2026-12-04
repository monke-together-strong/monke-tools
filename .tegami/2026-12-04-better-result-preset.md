---
packages:
  "@monke-together-strong/oxc-config":
    type: minor
---

### Add better-result framework preset

A package that depends on `better-result` now gets the `better-result/no-plain-result-error` rule at `"error"`. It rejects a plain object, array, literal or built-in error passed to `Result.err` or `new Err`, or returned from a `Result.try` or `Result.tryPromise` `catch` handler. The preset also disables `unicorn/throw-new-error`, which misreads `class X extends TaggedError("X")<Props> {}`.

Upgrading surfaces a finding at each such error until it becomes a `TaggedError` class. To defer that, set `"better-result/no-plain-result-error": "off"` in `rules`.
