import { existsSync, readFileSync, writeFileSync } from "node:fs";

export interface Booking {
  berth: string;
  boat: string;
  from: string;
  id: string;
  refund?: number;
  status: "booked" | "cancelled";
  to: string;
}

export interface Store {
  all: () => Booking[];
  put: (booking: Booking) => void;
}

/** Bookings in one JSON file, replaced as a whole on every change. */
export const fileStore = (file: string): Store => {
  const read = (): Booking[] =>
    existsSync(file) ? (JSON.parse(readFileSync(file, "utf-8")) as Booking[]) : [];

  return {
    all: read,
    put: (booking) => {
      const rest = read().filter((one) => one.id !== booking.id);
      writeFileSync(file, `${JSON.stringify([...rest, booking], null, 2)}\n`);
    }
  };
};

export const memoryStore = (bookings: Booking[] = []): Store => {
  const byId = new Map(bookings.map((one) => [one.id, one]));

  return {
    all: () => [...byId.values()],
    put: (booking) => {
      byId.set(booking.id, booking);
    }
  };
};
