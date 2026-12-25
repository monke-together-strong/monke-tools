---
packages:
  "@monke-together-strong/oxc-config":
    type: patch
---

## Ignore `node_modules` in workspace globs

Framework detection treated packages in `node_modules` as workspaces when a workspace glob such as `components/**` matched them. Their dependencies could enable framework presets, and a malformed `package.json` stopped the config from loading. Detection now skips `node_modules`.
