---
packages:
  "@monke-together-strong/kit":
    type: minor
---

## Check test scripts for missing cleanup wrappers

Run `mts-check-test-scripts` from the workspace root to check `package.json` scripts. It reports direct Bun, Node, Vitest, Vite+, and Playwright test commands missing `mts-test-run`.
