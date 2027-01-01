import type { Booking } from "./store.ts";

const COLUMNS = ["id", "berth", "boat", "from", "to", "status", "refund"] as const;

const cell = (value: number | string | undefined): string => {
  const text = String(value ?? "");

  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** Bookings as CSV, oldest first night first. */
export const toCsv = (bookings: Booking[]): string => {
  const rows = bookings.toSorted((a, b) => a.from.localeCompare(b.from));

  return [COLUMNS.join(","), ...rows.map((one) => COLUMNS.map((name) => cell(one[name])).join(","))]
    .join("\n")
    .concat("\n");
};
