import { expect, test } from "vite-plus/test";

import { createHolds } from "../src/holds.ts";

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("lets a berth go once its hold runs out", async () => {
  const holds = createHolds();
  holds.hold("A4", 20);
  await wait(10);
  expect(holds.has("A4")).toBe(true);
  await wait(15);
  expect(holds.has("A4")).toBe(false);
});
