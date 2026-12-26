export interface Holds {
  has: (berth: string) => boolean;
  /** Keep a berth for a caller who is still deciding. A new hold replaces the old one. */
  hold: (berth: string, ms: number) => void;
}

/** Short-lived holds on berths, kept in memory. */
export const createHolds = (): Holds => {
  const held = new Map<string, NodeJS.Timeout>();

  return {
    has: (berth) => held.has(berth),
    hold: (berth, ms) => {
      clearTimeout(held.get(berth));
      held.set(berth, setTimeout(() => held.delete(berth), ms).unref());
    }
  };
};
