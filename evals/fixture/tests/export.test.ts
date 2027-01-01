import { expect, test } from "vite-plus/test";

import { toCsv } from "../src/export.ts";

test("quotes names with commas and sorts by first night", () => {
  const csv = toCsv([
    {
      berth: "A4",
      boat: "Otter, Sea",
      from: "2027-05-03",
      id: "b-1",
      status: "booked",
      to: "2027-05-04"
    },
    {
      berth: "B1",
      boat: "Gannet",
      from: "2027-05-01",
      id: "b-2",
      status: "booked",
      to: "2027-05-02"
    }
  ]);

  expect(csv.split("\n").slice(1, 3)).toEqual([
    "b-2,B1,Gannet,2027-05-01,2027-05-02,booked,",
    'b-1,A4,"Otter, Sea",2027-05-03,2027-05-04,booked,'
  ]);
});
