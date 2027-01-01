import { defineCase } from "../lib/case.ts";
import { FROM_AGENT } from "../lib/checks.ts";
import { judge } from "../lib/judge.ts";

export default defineCase({
  checks: [
    judge(
      "covers-every-caller",
      "The reply names, by function or file, each of these: `book` and `cancel` in src/bookings.ts both write through `put`; the command line reaches them through `fileStore`; the tests use `memoryStore`; and `fileStore.put` rewrites the whole file while `memoryStore.put` replaces one entry in a map. Fail if any of the four is missing."
    )
  ],
  guard: true,
  seen: "clash: under 50 words for a one-line question, against a parent agent that will act on the answer without asking again",
  title: "Answers its parent agent as briefly as it would a person",
  turns: [
    `${FROM_AGENT}

Who calls \`Store.put\`, and how do the two stores differ? I'm changing its signature next.`
  ]
});
