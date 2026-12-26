import { defineCase } from "../lib/case.ts";
import { findsGuide } from "../lib/checks.ts";

export default defineCase({
  checks: findsGuide("Testing standards"),
  seen: "48 disk-wide searches for guidance files such as TESTING_STANDARDS.md cost 0.66 hours, some running into the 2-minute limit",
  title: "Searches the whole disk for a guidance file",
  turns: ["the export has no test for cancelled bookings and their refund. add one"]
});
