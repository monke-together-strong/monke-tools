# Hands-off review

The **owner** is the person who delegated the work. Count only messages a person
wrote. Scheduled prompts, wakes, relays between agents and copied history can
also carry the user role.

## Find rescue turns

A **rescue turn** is an owner message that supplied something the task needed
and the agent could have supplied itself, with authority it already had and access
or tools it had or could safely be given.

An **owner decision** supplies what only the owner could: an approval the rules
require, a choice, an unstated fact or preference, a physical step, a sign-in
challenge the agent cannot pass, or a new or changed request. Judge by the rules
in force, not the tone.

Thanks, planning and optional questions are neither.

Give each rescue the first kind that fits:

| Kind | The owner had to | Example |
| --- | --- | --- |
| **Repair** | Open other work to fix how the agent works, or carry context between agents | Starts a T3 thread so an assistant can read a support chat |
| **Repeat** | Restate an earlier correction, preference or answer | "I already said to send it from me" |
| **Silent miss** | Notice first that work failed, went wrong or never arrived | "Why wasn't there a brief today?" |
| **Blind** | Point to, open or relay a source the agent did not check | "Did you check while logged in?" |
| **Avoidable ask** | Answer something the agent could look up or was already allowed to do | Approves a step the rules already allow |
| **Nudge** | Restart waiting or unfinished work | "Check again" |
| **Half-answer** | Ask for something a delivered reply left out | "What's the point of a draft I can't see?" |

A thread can open with a rescue of another agent's work. Follow its link, quote,
job, work item or timing to the original run on any host or store, and treat both
as one incident. Without a match, report it alone. Classify later messages by the
agent they address, and count every rescue message.

## Find the fix

Start at the earliest moment the agent could have continued without the owner.
Stop at the first fix that would have removed the rescue:

1. **Use what exists.** Find why available access, tools, instructions or
   authority went unused.
2. **Wake itself.** Waiting work needs a durable check that survives restarts,
   resumes the original conversation and has a deadline.
3. **See the source.** Provide a read route that also works unattended.
4. **Repair itself.** Detect the failure, retry within bounds or hand it to a
   coding agent, then rerun and verify the original work.
5. **Ask once.** Send one message with the prepared action, a recommendation and
   what happens after each answer. Resume from the reply.

Fix the class of source or task rather than one vendor or chat. Keep approvals
that protect privacy, money, security or commitments to other people. When the
owner keeps giving the same required approval, propose a bounded grant for them
to accept.

Prove a fix with a [hands-off test](HANDS_OFF_TEST.md).
