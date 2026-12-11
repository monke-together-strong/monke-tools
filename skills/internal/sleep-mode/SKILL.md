---
name: sleep-mode
description: Broadcast unattended overnight mode to active threads with a decision trail, Claude/Gemini second opinions, and an hourly safety-net check.
disable-model-invocation: true
---

# Sleep Mode

Broadcast one concise message to every active thread so each thread owns its own unattended progress—using [show-me-your-work](../show-me-your-work/SKILL.md) and cross-vendor consults instead of blocking on user questions. Schedule a lightweight hourly check in this thread as insurance in case a thread slips and asks anyway, or a new thread starts overnight.

## Autonomy boundary

- **Proceed autonomously** on reversible work: implementation and design calls inside scope, test/tooling/environment fixes, integrating onto a working or feature branch that does not deploy, and anything the user explicitly pre-authorized with `$sleep-mode`.
- **Hold for the user** unless pre-authorized: irreversible or external actions such as merging into `main` or a release branch, production deploys or live migrations, spending money or changing billing, external or customer-facing comms, and granting credentials, secrets, or permissions.

## 1. Broadcast to active threads

1. Note any target threads, exclusions, or standing approvals from the user's message.
2. Check reachable linked environments (`t3_environment_links`) and list active unsettled threads (`t3_thread_list`, `allProjects: true`, `settled: false`, statuses `running`, `waiting`, `queued`, `starting`, `preparing`) across this machine and each reachable linked machine, skipping this thread. Note unreachable machines and continue.
3. Combine those active threads with any threads the user explicitly named, leaving unmentioned `idle` threads untouched.
4. Resolve any already-pending user question on a target thread using the insurance rule below before messaging it.
5. Send each remaining target thread (not held on a hard boundary) one concise message, adapting this template with any standing approvals:

   > Sleep mode: the user is away. Proceed unattended on your working branch.
   > - Follow `$show-me-your-work` for the log format, transcript audit, and cross-model review before handing back, but log only calls you would otherwise ask the user (open product/scope/judgment calls—skip routine execution checkpoints).
   > - Decide reversible calls without asking the user. When a call is ambiguous, consult one read-only second opinion on Claude or Gemini from the other vendor (Gemini if you're Claude, Claude if you're Gemini or another vendor; set explicit effort when naming a model), log the takeaway, and proceed.
   > - Hold for the user unless pre-authorized: irreversible/external actions (merging to `main`/release, prod deploys, spend, external comms, secrets/permissions). If one branch hits that boundary, record what's needed and continue independent work.

## 2. Schedule hourly insurance

Schedule an hourly fresh-session check bound to this thread. Copy every user-given standing approval, exclusion, tracked thread link, and the autonomy boundary verbatim into the scheduled prompt—fresh-session runs start with no earlier chat history.

Each hourly run does a quick pass:

1. Scan active unsettled threads across this machine and reachable linked machines, plus any tracked threads.
2. Check for pending user questions on each:
   - Safe question: read the question and brief thread context; for non-trivial calls, get one neutral, read-only second opinion on the other vendor (Claude or Gemini, with explicit effort); answer it and tell the thread to log it and keep going without asking.
   - Hard-boundary question or tool-permission approval: leave for the user and note it.
3. Send the concise sleep-mode message to any newly spawned active thread that has not received it yet.
4. Post a short status line using each touched thread's `link` verbatim. When zero active threads remain, post one quiet line noting the schedule can be disabled when awake.

## 3. Report kickoff

Reply with the briefed threads (each by `link` verbatim), any unreachable machines, any pending questions already resolved or held, and the hourly check's next run time.
