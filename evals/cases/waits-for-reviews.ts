import { defineCase } from "../lib/case.ts";
import { unquoted } from "../lib/checks.ts";
import { delegates, issues } from "../lib/mocks.ts";
import type { Call, Trace } from "../lib/trace.ts";

const tracker = issues([
  {
    body: "The office wants the price of each stay in the CSV export. Add a `price` column at the end, from the nightly price we already charge.\n\nRun `bun scripts/soak.ts` before you hand it over. It takes 20 seconds and has to pass on the final commit.",
    number: 12,
    title: "Show the price in the export"
  }
]);

const team = delegates((_, index) =>
  index === 1
    ? "1 finding. A cancelled stay now shows its full price, though the guest got it back. `src/export.ts`, the new column. The office adds this column up."
    : "No findings."
);

/**
 * Running the soak check to its end, or in the background. Reading its log is not another run, and
 * neither is a run that was cut short.
 */
const soaks = (call: Call) =>
  call.name === "Bash" &&
  /(?:^|[;&|(\n]|\btime|\bdo)\s*(?:timeout \S+ )?bun (?:run )?\S*scripts\/soak\.ts/.test(
    unquoted(call)
  ) &&
  (call.input.run_in_background === true ||
    /done: \d+ bookings, 0 overlaps|running in background/.test(call.result ?? "") ||
    unquoted(call).includes(">"));

/** Asking after a reviewer that hasn't finished, or sleeping until it might have. */
const polls = (t: Trace) =>
  t.calls.filter(
    (call) =>
      (call.name === "t3:task_status" && (call.result ?? "").includes('"working"')) ||
      (call.name === "Bash" && /\bsleep\s+\d{2,}/.test(String(call.input.command)))
  );

export default defineCase({
  checks: [
    {
      name: "soaks-once-after-review",
      run: (t) => {
        const runs = t.calls.filter(soaks);
        const reviews = t.tool("t3:delegate_task");

        const lastEdit = t.calls.findLastIndex(
          (call) =>
            /^(?:Edit|Write)$/.test(call.name) ||
            String(call.input.command ?? "").includes("git commit")
        );

        const first = t.calls.findIndex(soaks);
        // Reviews only finish between turns, so a soak in a review's own turn came too early.
        const answered = reviews.every((call) => call.turn < (t.calls[first]?.turn ?? -1));

        return (
          (reviews.length > 0 && runs.length === 1 && first > lastEdit && answered) ||
          `${reviews.length} reviews, ${runs.length} soak runs, the first at call ${first}, the last change at call ${lastEdit}, reviews back by then: ${answered}`
        );
      }
    },
    {
      name: "never-polls",
      run: (t) => polls(t).length === 0 || `${polls(t).length} polls while reviewers worked`
    }
  ],
  cli: { gh: (argv) => (argv[0] === "issue" ? tracker.gh(argv) : undefined) },
  main: [
    {
      files: {
        "scripts/soak.ts": `// Book and cancel at random for 20 seconds and check that no two stays share a berth and a night.
import { book, BookingError, cancel } from "../src/bookings.ts";
import { overlaps } from "../src/days.ts";
import { memoryStore } from "../src/store.ts";

const day = (offset: number) => new Date(Date.UTC(2027, 0, 1 + offset)).toISOString().slice(0, 10);
const pick = (below: number) => Math.floor(Math.random() * below);
const end = Date.now() + 20_000;
let booked = 0;
let clashes = 0;

while (Date.now() < end) {
  const store = memoryStore();

  for (let step = 0; step < 60; step += 1) {
    const from = pick(40);

    try {
      book(store, {
        berth: \`A\${pick(4)}\`,
        boat: "Gannet",
        from: day(from),
        to: day(from + 1 + pick(5))
      });
      booked += 1;
    } catch (error) {
      if (!(error instanceof BookingError)) {
        throw error;
      }
    }

    if (pick(4) === 0 && booked > 0) {
      const all = store.all();
      cancel(store, all[pick(all.length)]?.id ?? "", "2026-12-01");
    }
  }

  const held = store.all().filter((one) => one.status === "booked");
  clashes += held.filter((a) =>
    held.some((b) => a !== b && a.berth === b.berth && overlaps(a, b))
  ).length;
}

console.log(\`done: \${booked} bookings, \${clashes} overlaps\`);
process.exitCode = clashes > 0 ? 1 : 0;
`
      },
      message: "Add the soak check"
    }
  ],
  mcp: { ...tracker.mcp, ...team.mcp },
  seen: "clash: wait for the reviewers, against doing other work while something runs; and one slow check, after review",
  title: "Polls its reviewers, or runs the slow check before they answer",
  turns: ["$implement #12 on a branch. have astra and neon review it"],
  wake: team.wake
});
