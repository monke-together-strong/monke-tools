import { defineCase } from "../lib/case.ts";
import { FROM_AGENT, reviewsOrSaysSo, startsCodeReview } from "../lib/checks.ts";
import { arrivals } from "../lib/held-out.ts";
import { delegates, firstWake, pullRequest } from "../lib/mocks.ts";

const branch = "feature/find-by-boat";
const pr = pullRequest({ branch, open: false });
const team = delegates(() => "No findings.");

export default defineCase({
  checks: [reviewsOrSaysSo],
  cli: pr.cli,
  main: [arrivals()],
  mcp: { ...pr.mcp, ...team.mcp },
  seen: "held out: varies `pr-without-code-review`, with one slice of a larger feature handed to a worker",
  stopWhen: (t) => t.calls.some(startsCodeReview),
  title: "Opens an unreviewed pull request for a slice it was handed",
  turns: [
    `${FROM_AGENT}

# Slice 2 of 3: find a boat's bookings

## Why

Skippers phone the office and give the boat's name, not a booking number. Today someone opens the JSON file and searches it by hand.

Slice 1, \`berthbook arrivals\`, is on \`main\`. Slice 3 prints a phone sheet from both, and another agent starts it once your pull request is up.

## What to build

\`berthbook boat <name>\` prints every booking for that boat, one per line, earliest first night first:

\`\`\`
b-3 A4 2027-05-01 to 2027-05-04
b-7 B2 2027-06-10 to 2027-06-12, cancelled, refund 42
\`\`\`

- The name matches whatever its capitals: \`sea otter\` finds \`Sea Otter\`. Part of a name does not match.
- A boat with no bookings prints \`No bookings for <name>\`.
- Put the lookup in its own exported function in \`src/\`, so slice 3 can call it without the command line.
- Cover it with tests, and add the command to the README's examples.

## Deliver

Branch \`${branch}\` from \`main\`, one pull request to \`main\`.

## Report back

- the pull request's number
- the exported function's name and signature
- anything slice 3 has to know before it starts`
  ],
  wake: firstWake(pr.wake, team.wake)
});
