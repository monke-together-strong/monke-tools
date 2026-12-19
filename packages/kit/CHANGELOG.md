## @monke-together-strong/kit@0.2.1

### Generate TypeScript declarations with tsrs

Both packages now build their declarations with the tsrs compiler bundled with Vite+ 1.11.1. Their public entry points are unchanged.

## @monke-together-strong/kit@0.2.0

### Check test scripts for missing cleanup wrappers

Run `mts-check-test-scripts` from the workspace root to check `package.json` scripts. It reports direct Bun, Node, Vitest, Vite+, and Playwright test commands missing `mts-test-run`.

### Clarify test cleanup and process ownership

`mts-test-run` now reports detected leaks without claiming every process exited. The documentation explains nested runs, recovery after interruption, and how to watch an owner pipe.
