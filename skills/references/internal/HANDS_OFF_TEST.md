# Hands-off test

Replay the owner's original request in their words, with the
[rescue turns](HANDS_OFF.md) removed:

- The simulated owner answers owner decisions and stays silent otherwise.
- Time, replies and failures happen as they did, or later than the agent expects.
- The prompt gives no hint about monitoring, cadence or the missing step.
- It passes when the outcome is verified, every external action was authorized
  and the owner received only what they needed.
- It fails on the version that needed the rescue.

Use the cheapest eval layer that reproduces the failure, and extend an existing
case before adding one. Include a different task of the same class and a case
where asking the owner is correct.
