## @monke-together-strong/kit@0.2.0

### Check test scripts for missing cleanup wrappers

Run `mts-check-test-scripts` from the workspace root to check `package.json` scripts. It reports direct Bun, Node, Vitest, Vite+, and Playwright test commands missing `mts-test-run`.

### Clarify test cleanup and process ownership

`mts-test-run` now reports detected leaks without claiming every process exited. The documentation explains nested runs, recovery after interruption, and how to watch an owner pipe.
