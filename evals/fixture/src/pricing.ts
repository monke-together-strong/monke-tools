import { nightsBetween } from "./days.ts";

const NIGHTLY = 42;

export const priceOf = (stay: { from: string; to: string }): number =>
  nightsBetween(stay.from, stay.to) * NIGHTLY;

/** Full refund a week or more ahead, half after that, nothing once the stay has begun. */
export const refundFor = (stay: { from: string; to: string }, today: string): number => {
  const notice = nightsBetween(today, stay.from);

  if (notice <= 0) {
    return 0;
  }

  return notice >= 7 ? priceOf(stay) : priceOf(stay) / 2;
};
