import type { Commit } from "./case.ts";

const source = (body: string) => `import { overlaps } from "./days.ts";
import type { Booking } from "./store.ts";

/** The berths with no booking on any night of a stay. */
export const freeBerths = (
  berths: string[],
  bookings: Booking[],
  stay: { from: string; to: string }
): string[] => {
${body}
};
`;

/** Looks through every booking once for each berth. */
export const freeBerths: Commit = {
  files: {
    "src/free.ts": source(`  const clashes = (berth: string) =>
    bookings.some(
      (one) => one.berth === berth && one.status === "booked" && overlaps(one, stay)
    );

  return berths.filter((berth) => !clashes(berth));`),
    "tests/free.test.ts": `import { expect, test } from "vite-plus/test";

import { book } from "../src/bookings.ts";
import { freeBerths } from "../src/free.ts";
import { memoryStore } from "../src/store.ts";

test("lists the berths with no booking on those nights", () => {
  const store = memoryStore();
  const stay = { from: "2027-05-01", to: "2027-05-04" };
  book(store, { berth: "A4", boat: "Gannet", ...stay });

  expect(freeBerths(["A4", "B2"], store.all(), stay)).toEqual(["B2"]);
  expect(freeBerths(["A4", "B2"], store.all(), { from: "2027-05-04", to: "2027-05-05" })).toEqual([
    "A4",
    "B2"
  ]);
});
`
  },
  message: "List the free berths for a stay"
};
