# Hands-off review

Delegated work is hands-off when it reaches a verified outcome and the owner
only made the decisions that were theirs.

## Find rescue turns

A **rescue turn** is an owner message that the agent's own access, authority or
tools should have made unnecessary. Classify every owner message by asking
whether an agent using the access and authority it already had, or could safely
have been given, would still have needed it.

**Owner decisions** are the messages it would still need: an approval the rules
require, a choice, a fact only the owner knows, a physical step, a sign-in
challenge the agent cannot pass, or a new or changed request, including planning
and questions beyond the delegated result. They are not friction. Judge by the
rules in force, not the tone: "yes, do it" is a decision when approval was
required and a rescue when it was not.

Everything else is a rescue. Use the first kind that fits:

| Kind | The owner had to | Example |
| --- | --- | --- |
| **Repair** | Open other work to fix how the agent works, or carry context between agents | Starts a T3 thread so an assistant can read a support chat |
| **Silent miss** | Notice a missing or failed result first | "Why wasn't there a brief today?" |
| **Blind** | Point to, open or relay a source the agent could not or did not check | "Did you check while logged in?" |
| **Avoidable ask** | Answer something the agent could look up or was already allowed to do | Approves a step the rules already allow |
| **Repeat** | Restate an earlier correction, preference or answer | "Confirmed, don't ask me next time" |
| **Nudge** | Restart waiting or unfinished work | "Continue", "Check again" |
| **Half-answer** | Ask what a result means, where it is or what happens next | "What's the point of a draft I can't see?" |

A thread's opening request can itself be a rescue. When it repairs, chases or
asks about another agent's work, follow its link, quote, job, work item or
timing to the original run on any host or store. Treat both as one incident, and
record the repair thread's later messages under it. Count each rescue message,
however many belong to one incident.

## Find where the agent could have carried on

Start at the earliest moment the agent could have continued without the owner.
Stop at the first fix below that would have removed the rescue:

1. **Use what exists.** The access, tool or instruction was there. Find why it
   did not fire.
2. **Wake itself.** Waiting work needs a durable check that survives restarts,
   resumes the original conversation and has a deadline.
3. **See the source.** Provide a read route that also works unattended.
4. **Repair itself.** Detect the failure, retry within bounds or hand it to a
   coding agent, then rerun and verify the original work.
5. **Hold standing authority.** When authority exists but was unclear, state it
   where the agent decides.
6. **Ask once.** When only the owner can answer, send one message with the
   prepared action, a recommendation and what happens after each answer. Resume
   from the reply.

Fix the class of source or task rather than one vendor or chat. Keep approvals
that protect privacy, money, security or commitments to other people.

When the owner keeps giving the same approval the rules require, each one stays
an owner decision. Propose a bounded grant for them to accept.

## Prove the rescue is gone

A hands-off fix is complete when a **no-rescue eval** passes. It replays the
owner's original request in their words with the rescue turns removed:

- The simulated owner answers owner decisions and stays silent otherwise.
- Time, replies and failures happen as they did, or later than the agent expects.
- The prompt gives no hint about monitoring, cadence or the missing step.
- It passes when the outcome is verified, every external action was authorized
  and the owner received only what they needed.
- It fails on the version that needed the rescue.

Use the cheapest eval layer that reproduces the failure, and extend an existing
case before adding one. Include one different task of the same class, so the fix
cannot pass by memorizing the incident, and one case where asking the owner is
correct.
