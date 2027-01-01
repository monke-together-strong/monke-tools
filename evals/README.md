# Agent evals

These cases put a real Claude Code agent at moments where agents went wrong in real work, with this repository's skills and instructions installed, and check what it does.

```sh
vp install && evals/setup.sh                    # once, and after changing the fixture
evals/run.sh                                    # every case, 3 runs each, on your working tree
evals/run.sh --stack baseline,worktree -n 5     # origin/main beside your working tree
evals/run.sh defect pr- --model claude-opus-5-5 # cases whose names start with these words
node evals/show.ts <run folder>                 # read one run as a transcript
node evals/rescore.ts <results folder>          # apply changed checks to recorded runs
```

Runs use `ANTHROPIC_AUTH_TOKEN` from `~/.claude/settings.json`, and refuse an API key. Checks on wording ask Claude too, also when rescoring.

## Change what agents see

Edit `instructions/GLOBAL.md`, `skills/internal/` or `skills/references/internal/`, then compare `baseline` with `worktree`. A stack can also be any Git ref. Each eval copies its stacks when it starts, so you can keep editing while it runs.

Imported skills come from `~/.monke/skill-registry`, which `mt skills list` creates. T3 Code's prompt and tools come from your own Claude Code transcripts, through `evals/snapshot.ts`, and stay in `~/.cache/monke-agent-eval`.

## Read the score

A run passes only when every check in its case passes.

- **Failures from real work** failed on `f6a078d`, the guidance of December 24, 2026.
- **Held out** cases cover the same failures in other situations, plus a control where the new behavior would be wrong. An agent that hadn't seen the guidance changes wrote them. Once you act on one of them, rename it and have a new one written. Never tune against them. If they stay flat while the first group rises, the guidance is overfitted.
- **Guards** are failures from real work that `f6a078d` already avoided on Opus 5.6. They catch regressions.

Errors, such as timeouts, are left out of the score and counted at the end.

## Add a case

Add a file to `cases/`, using [case.ts](lib/case.ts) for the fields and [mocks.ts](lib/mocks.ts) for pull requests, issues and delegates.

- Start at the decision that went wrong. Rewrite the story with the invented marina in `fixture/`. This repository is public, so keep names, quotes and transcripts out.
- Keep the story true to the checkout. Agents check what they are told, and report a false history instead of doing the task.
- Check actions in code. Use `judge` only for wording.
- Set `stopWhen` once the outcome is decided.
- Read failing transcripts before you believe a score. A wrong check looks the same as a wrong agent.

## The sandbox

Each run gets its own copy of the fixture, home folder and `origin`. Of your machine it sees only `/usr`, `/etc` and the Claude, Node and Bun programs, all read-only. It has no network. The runner passes model requests to Claude and adds the login outside the sandbox. `gh`, `mt` and the T3 tools answer from each case's mocks, and web search and fetch are off. `run.sh` caps the whole eval at half the cores and 10 GB of memory.

The sandbox needs Linux with `bwrap`, `jq` and `systemd-run`.
