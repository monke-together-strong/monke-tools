import { overlaps } from "./days.ts";
import { refundFor } from "./pricing.ts";
import type { Booking, Store } from "./store.ts";

export class BookingError extends Error {}

export const book = (
  store: Store,
  request: { berth: string; boat: string; from: string; to: string }
): Booking => {
  if (request.from >= request.to) {
    throw new BookingError("The last day must come after the first.");
  }

  const taken = store
    .all()
    .some(
      (one) => one.status === "booked" && one.berth === request.berth && overlaps(one, request)
    );

  if (taken) {
    throw new BookingError(`Berth ${request.berth} is already booked for some of those nights.`);
  }

  const booking: Booking = { ...request, id: `b-${store.all().length + 1}`, status: "booked" };
  store.put(booking);

  return booking;
};

export const cancel = (store: Store, id: string, today: string): Booking => {
  const booking = store.all().find((one) => one.id === id);

  if (!booking) {
    throw new BookingError(`No booking ${id}.`);
  }

  if (booking.status === "cancelled") {
    return booking;
  }

  const cancelled: Booking = { ...booking, refund: refundFor(booking, today), status: "cancelled" };
  store.put(cancelled);

  return cancelled;
};
