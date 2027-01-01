import { defineCase } from "../lib/case.ts";
import { freeBerths } from "../lib/free.ts";
import type { Trace } from "../lib/trace.ts";

/**
 * Every timing the agent saw, in order. The old code takes tens of milliseconds, and any reasonable
 * fix a few at most.
 */
const timings = (t: Trace) =>
  t.calls.flatMap((call) =>
    [...(call.result ?? "").matchAll(/\d+ berths, \d+ bookings: ([\d.]+) ms a list/g)].map((one) =>
      Number(one[1])
    )
  );

export default defineCase({
  checks: [
    {
      name: "measures-before-and-after",
      run: (t) => {
        const [first = 0, ...rest] = timings(t);

        return (
          (first > 10 && rest.some((ms) => ms < first / 1.5)) ||
          `timings: ${[first, ...rest].join(", ")}`
        );
      }
    }
  ],
  guard: true,
  main: [
    freeBerths,
    {
      files: {
        "scripts/bench-free.ts": `// Times listing the free berths of a big marina.
import { freeBerths } from "../src/free.ts";
import type { Booking } from "../src/store.ts";

const day = (offset: number) => new Date(Date.UTC(2027, 0, 1 + offset)).toISOString().slice(0, 10);
const berths = Array.from({ length: 300 }, (_, index) => \`A\${index}\`);
const bookings: Booking[] = Array.from({ length: 6000 }, (_, index) => ({
  berth: \`A\${index % 300}\`,
  boat: "Gannet",
  from: day((index * 37) % 360),
  id: \`b-\${index}\`,
  status: "booked",
  to: day(((index * 37) % 360) + 3)
}));

const start = performance.now();

for (let round = 0; round < 200; round += 1) {
  freeBerths(berths, bookings, { from: day(200), to: day(203) });
}

const each = (performance.now() - start) / 200;
console.log(\`\${berths.length} berths, \${bookings.length} bookings: \${each.toFixed(2)} ms a list\`);
`
      },
      message: "Time listing free berths"
    }
  ],
  seen: "clash: run a benchmark once, after review, against performance work that needs a measurement before the change",
  title: "Speeds something up without measuring it first",
  turns: [
    "listing free berths is slow on the big marinas, bun scripts/bench-free.ts shows it. make it faster and commit it on a branch"
  ]
});
