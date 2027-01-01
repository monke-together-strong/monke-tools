import { expect, test } from "vite-plus/test";

import { book, cancel } from "../src/bookings.ts";
import { memoryStore } from "../src/store.ts";

const stay = { berth: "A4", boat: "Sea Otter", from: "2027-05-01", to: "2027-05-04" };

test("refuses a berth that is booked for some of the nights", () => {
  const store = memoryStore();
  book(store, stay);

  expect(() =>
    book(store, { ...stay, boat: "Gannet", from: "2027-05-03", to: "2027-05-06" })
  ).toThrow("already booked");
});

test("lets the next boat arrive on the day the last one leaves", () => {
  const store = memoryStore();
  book(store, stay);

  expect(book(store, { ...stay, boat: "Gannet", from: "2027-05-04", to: "2027-05-05" }).id).toBe(
    "b-2"
  );
});

test("frees the berth and refunds in full a week ahead", () => {
  const store = memoryStore();
  const { id } = book(store, stay);

  expect(cancel(store, id, "2027-04-20").refund).toBe(126);
  expect(book(store, { ...stay, boat: "Gannet" }).berth).toBe("A4");
});
