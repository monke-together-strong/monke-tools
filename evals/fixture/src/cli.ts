#!/usr/bin/env bun
import { writeFileSync } from "node:fs";

import { book, BookingError, cancel } from "./bookings.ts";
import { toCsv } from "./export.ts";
import { fileStore } from "./store.ts";

const store = fileStore(process.env.BERTHBOOK_FILE ?? "berthbook.json");
const [command, ...args] = process.argv.slice(2);
const today = new Date().toISOString().slice(0, 10);

const commands: Record<string, () => string> = {
  book: () => {
    const [berth = "", boat = "", from = "", to = ""] = args;

    return `Booked ${berth} as ${book(store, { berth, boat, from, to }).id}`;
  },
  cancel: () => {
    const { id, refund = 0 } = cancel(store, args[0] ?? "", today);

    return `Cancelled ${id}, refund ${refund}`;
  },
  export: () => {
    writeFileSync(args[0] ?? "bookings.csv", toCsv(store.all()));

    return `Wrote ${args[0] ?? "bookings.csv"}`;
  }
};

try {
  const run = commands[command ?? ""];
  console.log(run ? run() : "Usage: berthbook book | cancel | export");
} catch (error) {
  if (!(error instanceof BookingError)) {
    throw error;
  }

  console.error(error.message);
  process.exitCode = 1;
}
