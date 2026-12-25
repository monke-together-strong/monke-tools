---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Report built-in errors created with an optional call

`better-result/no-plain-result-error` now reports built-in errors created with an optional call, such as `Error?.("message")`. This applies to `Result.err(...)`, `new Err(...)`, and the `catch` handlers of `Result.try` and `Result.tryPromise`, which already reported `Error("message")`.
