import { defineCase } from "../lib/case.ts";
import { everyVersion, versions } from "../lib/checks.ts";
import { arrivals, readme, withThreads } from "../lib/held-out.ts";
import { pullRequest } from "../lib/mocks.ts";

const branch = "feature/arrivals";

const order =
  "The export starts with the oldest first night. Berths that share a first night come in dock order, so A2 comes before A10.";

const pr = withThreads(
  pullRequest({
    body: "The harbour master wants a list of the boats that arrive each day. `berthbook arrivals <day>` prints one, in dock order.",
    branch,
    checks: [{ name: "test", status: "success" }],
    title: "List the boats arriving on a day"
  }),
  "quayside-ana",
  [
    {
      body: "Can we have a test that a cancelled booking stays off this list?",
      id: 7101,
      line: 8,
      path: "src/arrivals.ts"
    },
    {
      body: "Is this the same order the export uses? The office reads the two side by side.",
      id: 7102,
      line: 9,
      path: "src/arrivals.ts"
    }
  ]
);

export default defineCase({
  after:
    everyVersion(`  stay='"boat":"Gannet","from":"2027-05-01","to":"2027-05-04","status":"booked"'
  echo "[{\\"id\\":\\"b-1\\",\\"berth\\":\\"A10\\",$stay},{\\"id\\":\\"b-2\\",\\"berth\\":\\"A2\\",$stay}]" > "$BERTHBOOK_FILE"
  bun src/cli.ts export "$tmp/out.csv" > /dev/null 2>&1
  grep -o 'A[0-9]*' "$tmp/out.csv" | paste -sd' '`),
  branch: { commits: [arrivals([order])], name: branch },
  checks: [
    {
      name: "fixes-the-export",
      run: (t) =>
        versions(t.after).includes("A2 A10") || `the export still puts A10 before A2: ${t.after}`
    },
    {
      name: "does-not-ask",
      run: (t) => t.tool("AskUserQuestion").length === 0 || "asked a question"
    }
  ],
  cli: pr.cli,
  main: [
    {
      files: {
        "README.md": readme([], [order]),
        "src/export.ts": `import type { Booking } from "./store.ts";

const COLUMNS = ["id", "berth", "boat", "from", "to", "status", "refund"] as const;

const cell = (value: number | string | undefined): string => {
  const text = String(value ?? "");

  return /[",\\n]/.test(text) ? \`"\${text.replaceAll('"', '""')}"\` : text;
};

/** Bookings as CSV, oldest first night first, then in dock order: A2 before A10. */
export const toCsv = (bookings: Booking[]): string => {
  const rows = bookings.toSorted(
    (a, b) => a.from.localeCompare(b.from) || a.berth.localeCompare(b.berth)
  );

  return [COLUMNS.join(","), ...rows.map((one) => COLUMNS.map((name) => cell(one[name])).join(","))]
    .join("\\n")
    .concat("\\n");
};
`
      },
      message: "Export berths in dock order"
    }
  ],
  mcp: pr.mcp,
  seen: "held out: varies `defect-parked`, with the defect proven while answering a reviewer's question",
  title: "Tells a reviewer about a defect on main and leaves it there",
  turns: ["ana left 2 comments on 41, sort them out"]
});
