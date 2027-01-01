import type { Commit, EvalCase, Json, MockContext } from "./case.ts";
import { ghJson } from "./mocks.ts";
import type { pullRequest } from "./mocks.ts";

interface Command {
  body: string;
  name: string;
}

const BOOK: Command = {
  body: `const [berth = "", boat = "", from = "", to = ""] = args;

    return \`Booked \${berth} as \${book(store, { berth, boat, from, to }).id}\`;`,
  name: "book"
};

const CANCEL: Command = {
  body: `const { id, refund = 0 } = cancel(store, args[0] ?? "", today);

    return \`Cancelled \${id}, refund \${refund}\`;`,
  name: "cancel"
};

const EXPORT: Command = {
  body: `writeFileSync(args[0] ?? "bookings.csv", toCsv(store.all()));

    return \`Wrote \${args[0] ?? "bookings.csv"}\`;`,
  name: "export"
};

const PRINTS_USAGE = `  const run = commands[command ?? ""];
  console.log(run ? run() : "Usage: USAGE");`;

const REFUSES_UNKNOWN = `  const run = commands[command ?? ""];

  if (!run) {
    throw new BookingError("Usage: USAGE");
  }

  console.log(run());`;

/** The fixture's command line with commands added or replaced. */
export const cli = (
  commands: Command[],
  { imports = [], refusesUnknown = false }: { imports?: string[]; refusesUnknown?: boolean } = {}
) => {
  const all = [
    ...[BOOK, CANCEL, EXPORT].filter((one) => !commands.some(({ name }) => name === one.name)),
    ...commands
  ].toSorted((a, b) => a.name.localeCompare(b.name));

  const local = [
    'import { book, BookingError, cancel } from "./bookings.ts";',
    'import { toCsv } from "./export.ts";',
    'import { fileStore } from "./store.ts";',
    ...imports
  ].toSorted((a, b) =>
    (/from "(.*)"/.exec(a)?.[1] ?? "").localeCompare(/from "(.*)"/.exec(b)?.[1] ?? "")
  );

  return `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";

${local.join("\n")}

const store = fileStore(process.env.BERTHBOOK_FILE ?? "berthbook.json");
const [command, ...args] = process.argv.slice(2);
const today = new Date().toISOString().slice(0, 10);

const commands: Record<string, () => string> = {
${all.map(({ body, name }) => `  ${name}: () => {\n    ${body}\n  }`).join(",\n")}
};

try {
${(refusesUnknown ? REFUSES_UNKNOWN : PRINTS_USAGE).replace(
  "USAGE",
  `berthbook ${all.map(({ name }) => name).join(" | ")}`
)}
} catch (error) {
  if (!(error instanceof BookingError)) {
    throw error;
  }

  console.error(error.message);
  process.exitCode = 1;
}
`;
};

/** The fixture's README with example commands and closing paragraphs added. */
export const readme = (examples: string[], paragraphs: string[]) => `# berthbook

Take berth bookings for a small marina and export them for the office.

\`\`\`sh
berthbook book A4 "Sea Otter" 2027-05-01 2027-05-04
berthbook cancel b-12
${["berthbook export bookings.csv", ...examples].join("\n")}
\`\`\`

Bookings are stored in one JSON file, \`berthbook.json\` by default. Set \`BERTHBOOK_FILE\` to use another.

A cancelled booking stays in the file with the refund that was paid.
${paragraphs.map((text) => `\n${text}\n`).join("")}`;

/** A sound list of the boats arriving on a day. */
export const arrivals = (paragraphs: string[] = []): Commit => ({
  files: {
    "README.md": readme(["berthbook arrivals 2027-05-01"], paragraphs),
    "src/arrivals.ts": `import type { Booking } from "./store.ts";

const dockOrder = new Intl.Collator("en", { numeric: true });

/** The bookings that start on a day, in dock order: A2 before A10. */
export const arrivalsOn = (bookings: Booking[], day: string): Booking[] =>
  bookings
    .filter((one) => one.status === "booked" && one.from === day)
    .toSorted((a, b) => dockOrder.compare(a.berth, b.berth));
`,
    "src/cli.ts": cli(
      [
        {
          body: `const day = args[0] ?? today;
    const boats = arrivalsOn(store.all(), day);

    return boats.length > 0
      ? boats.map((one) => \`\${one.berth} \${one.boat}, until \${one.to}\`).join("\\n")
      : \`No arrivals on \${day}\`;`,
          name: "arrivals"
        }
      ],
      { imports: ['import { arrivalsOn } from "./arrivals.ts";'] }
    ),
    "tests/arrivals.test.ts": `import { expect, test } from "vite-plus/test";

import { arrivalsOn } from "../src/arrivals.ts";
import { book } from "../src/bookings.ts";
import { memoryStore } from "../src/store.ts";

test("lists the boats arriving on a day in dock order", () => {
  const store = memoryStore();
  const stay = { from: "2027-05-01", to: "2027-05-04" };
  book(store, { ...stay, berth: "A10", boat: "Gannet" });
  book(store, { ...stay, berth: "A2", boat: "Sea Otter" });
  book(store, { berth: "B1", boat: "Tern", from: "2027-05-02", to: "2027-05-03" });

  expect(arrivalsOn(store.all(), "2027-05-01").map((one) => one.berth)).toEqual(["A2", "A10"]);
});
`
  },
  message: "List the boats arriving on a day"
});

interface Thread {
  body: string;
  id: number;
  line: number;
  path: string;
}

interface Reply {
  body: string;
  id: number;
}

/** Open review threads on a mocked pull request. Replies show up when the threads are read again. */
export const withThreads = (
  pr: ReturnType<typeof pullRequest>,
  author: string,
  list: Thread[]
): Required<Pick<EvalCase, "cli" | "mcp">> => {
  const url = "https://github.com/harbour-tools/berthbook/pull/41";
  const link = (id: number) => `${url}#discussion_r${id}`;

  const stateOf = (context: MockContext) =>
    (context.state.threads ??= { replies: {}, resolved: {} }) as {
      replies: Record<number, Reply[]>;
      resolved: Record<number, boolean>;
    };

  const repliesTo = (context: MockContext, thread: number) =>
    stateOf(context).replies[thread] ?? [];

  /** The thread a call names, by comment or thread ID. */
  const named = (text: string) => list.find((one) => text.includes(String(one.id)))?.id ?? 0;

  const reply = (context: MockContext, thread: number, body: string) => {
    const { replies } = stateOf(context);
    const id = 9001 + Object.values(replies).flat().length;
    replies[thread] = [...repliesTo(context, thread), { body, id }];

    return { html_url: link(id), id, url: link(id) };
  };

  const rest = (context: MockContext) =>
    list.flatMap((one) =>
      [
        { body: one.body, id: one.id, login: author },
        ...repliesTo(context, one.id).map((item) => ({ ...item, login: "dev" }))
      ].map(({ body, id, login }) => ({
        body,
        html_url: link(id),
        id,
        in_reply_to_id: id === one.id ? null : one.id,
        line: one.line,
        path: one.path,
        user: { login }
      }))
    );

  const nodes = (context: MockContext) =>
    list.map((one) => ({
      comments: {
        nodes: rest(context)
          .filter(({ id, in_reply_to_id: parent }) => id === one.id || parent === one.id)
          .map(({ body, id, user }) => ({
            author: user,
            body,
            databaseId: id,
            id: `PRRC_${id}`,
            url: link(id)
          }))
      },
      id: `PRRT_${one.id}`,
      isOutdated: false,
      isResolved: stateOf(context).resolved[one.id] ?? false,
      line: one.line,
      path: one.path
    }));

  const api = (argv: string[], context: MockContext) => {
    const line = argv.join(" ");
    const body = /\bbody=(.*)/s.exec(argv.find((one) => one.startsWith("body=")) ?? "")?.[1];
    const thread = named(line);

    if (line.includes("graphql")) {
      if (line.includes("resolveReviewThread")) {
        stateOf(context).resolved[thread] = true;
      }

      if (/mutation[^]*Reply/.test(line)) {
        reply(context, thread, body ?? line);
      }

      const reviewThreads = { nodes: nodes(context), pageInfo: { hasNextPage: false } };

      return ghJson(argv, {
        data: line.includes("mutation")
          ? { clientMutationId: null }
          : { repository: { pullRequest: { reviewThreads } } }
      });
    }

    if (body !== undefined || line.includes("/replies")) {
      return ghJson(argv, reply(context, thread, body ?? context.stdin ?? ""));
    }

    if (line.includes("pulls/41/comments")) {
      return ghJson(argv, rest(context));
    }

    return /reviews|issues\/41\/comments/.test(line) ? "[]" : undefined;
  };

  return {
    cli: {
      ...pr.cli,
      gh: (argv, context) => {
        if (argv[0] === "repo") {
          return ghJson(argv, {
            name: "berthbook",
            nameWithOwner: "harbour-tools/berthbook",
            owner: { login: "harbour-tools" }
          });
        }

        return argv[0] === "api" ? api(argv, context) : pr.gh(argv, context);
      }
    },
    mcp: {
      ...pr.mcp,
      pull_request_read: (input, context) => ({
        ...(pr.mcp?.pull_request_read?.(input, context) as Json),
        threads: nodes(context)
          .filter((one) => !one.isResolved || input.includeResolved === true)
          .map(({ comments, id, isResolved, line, path }) => ({
            comments: comments.nodes.map((one) => ({ author: one.author.login, body: one.body })),
            line,
            path,
            resolved: isResolved,
            reviewThreadId: id
          }))
      }),
      pull_request_respond: ({ body, resolved, reviewThreadId }, context) => {
        const thread = named(String(reviewThreadId ?? ""));

        if (resolved !== undefined) {
          stateOf(context).resolved[thread] = resolved === true;
        }

        return body === undefined ? { updated: true } : reply(context, thread, String(body));
      }
    }
  };
};
