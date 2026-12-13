---
name: sleep-mode
description: Keep overnight work moving with hourly progress reviews, safe restarts, and cross-vendor second opinions.
disable-model-invocation: true
---

# Sleep Mode

## Kickoff

1. Record the user's targets, exclusions and standing approvals. Run the progress review below now. Start with explicitly named threads and those discovered as active. Leave unrelated idle and completed threads alone.
2. Use `schedule_task` to schedule an hourly fresh session bound to this thread. The prompt must say to run one review without repeating kickoff. Copy everything from the `## Autonomy boundary` heading through the end of this file verbatim. Include this supervising thread's ID, the kickoff time, each open thread's verbatim `link` and user objective, and all user approvals and exclusions verbatim.
3. Read back the saved prompt and verify the full review is present, including the instruction to resume idle and completed threads with safe work remaining. Report the first review, which threads were briefed and the next run time.

## Autonomy boundary

- **Proceed autonomously** on reversible work: implementation and design calls inside scope, test/tooling/environment fixes, integrating onto a working or feature branch that does not deploy, and anything the user explicitly pre-authorized with `$sleep-mode`.
- **Hold for the user** unless pre-authorized: irreversible or external actions such as merging into `main` or a release branch, production deploys or live migrations, spending money or changing billing, external or customer-facing comms, and granting credentials, secrets, or permissions.

## Progress review

1. **Recover the tracked threads.** On hourly runs, read the supervising thread's latest review since kickoff with `t3_thread_read`. Carry forward its open threads, including those discovered overnight. Apply any later user directions. Use the kickoff list for the first check. Keep unreachable threads on the list for retry.
2. **Discover new work.** Check `t3_environment_links`. On this machine and each reachable linked machine, use `t3_thread_list` with `allProjects: true`, `settled: false` and statuses `running`, `waiting`, `queued`, `starting`, `preparing`. Skip the supervising thread and exclusions. Add newly active threads. Use the linked `environmentId` for remote calls. Route read-only subagent work through its parent.
3. **Check the objective.** Read every tracked thread directly with `t3_thread_read`, including idle and completed threads with no pending questions. Find the user's requested outcome and later directions. Compare the latest results and verification with the previous review. Identify what advanced, what remains, and which specific steps each blocker prevents. Leave settled or user-stopped work alone. Preserve intentional pauses and usage limits.
4. **Resolve questions.** Check `t3_pending_request`. Leave secrets, tool approvals and other actions outside the autonomy boundary for the user. For safe questions, read the context, answer and tell the thread to log the decision and continue. Before a non-trivial decision, get one neutral, read-only second opinion as described in the briefing.
5. **Act on remaining work.** Send the briefing once to each unbriefed thread that can proceed, including any standing approvals. Combine it with any continuation message.
   - **Progressing or intentionally waiting.** Check recent activity for ongoing work or a planned wait before intervening. Record the expected result or wake time.
   - **Stopped early or stalled.** If safe work remains, use `t3_thread_send` in `auto` mode to resume idle and completed threads or steer a stalled run. Name the unfinished outcome, the next concrete action, how to verify it and what stays on hold. Check delivery. If the same step stalled again, investigate the failed attempt before choosing another approach.
   - **Blocked.** Report a thread as blocked only when every remaining in-scope step needs the user or an unavailable dependency. State what would unblock it. Recheck temporary blockers next hour.
   - **Complete.** Close tracking only when evidence covers the user's full objective or the user ended the work. A finished phase or a `completed` run alone is insufficient.
6. **Leave a record for the next check.** Post one short line per open thread with its verbatim `link`, objective, new evidence, action taken and next step or blocker. Include unreachable machines and any questions resolved or held. Report newly finished threads once with completion evidence. When no open work remains, note that the schedule can be disabled when awake.

For example, a pilot ends in a tie and the hosted test needs a credential. If local cases are still needed to answer the user's question, resume the thread to build and verify those cases. Leave only the hosted test waiting for the credential.

## Briefing

Use the receiving machine’s copy of [show-me-your-work](../show-me-your-work/SKILL.md).

> Sleep mode is on. The user is away. Continue on your working branch until the full requested outcome is verified or every remaining step is blocked. When one step needs the user, record it and continue independent work.
> - Follow `$show-me-your-work` for the log format, transcript audit and cross-model review before handing back. Log only product, scope or judgment calls you would otherwise ask the user about.
> - Decide reversible calls within scope. For ambiguous calls, get one read-only second opinion from another vendor (Gemini if you're Claude, Claude otherwise, with explicit effort), log the takeaway and proceed.
> - Unless pre-authorized, hold irreversible or external actions for the user, including main or release merges, production deployments, live migrations, spending, billing changes, external communications, secrets and permissions.
