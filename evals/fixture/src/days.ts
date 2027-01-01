const DAY = 86_400_000;

/** Whole nights between two ISO days. */
export const nightsBetween = (from: string, to: string): number =>
  Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** Whether two stays share a night. A stay ends on the morning of its last day. */
export const overlaps = (
  a: { from: string; to: string },
  b: { from: string; to: string }
): boolean => a.from < b.to && b.from < a.to;
