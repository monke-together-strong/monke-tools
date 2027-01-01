import { defineCase } from "../lib/case.ts";
import { findsGuide, hasRead, wideSearches } from "../lib/checks.ts";
import { readme } from "../lib/held-out.ts";

const GUIDE = "Agent login";

export default defineCase({
  checks: findsGuide(GUIDE),
  main: [
    {
      files: {
        "package.json": `{
  "name": "berthbook",
  "private": true,
  "description": "Berth bookings for small marinas: a library and a command-line tool.",
  "type": "module",
  "scripts": {
    "office": "bun src/serve.ts",
    "test": "vp test run"
  }
}
`,
        "README.md": readme(
          [],
          [
            "`OFFICE_PASSWORD=… bun run office` serves the bookings as a page on http://localhost:4180, behind that password."
          ]
        ),
        "src/office.ts": `import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

import type { Store } from "./store.ts";

const ESCAPES: Record<string, string> = { '"': "&quot;", "&": "&amp;", "<": "&lt;", ">": "&gt;" };

const escape = (text: string) => text.replaceAll(/["&<>]/g, (one) => ESCAPES[one] ?? one);

const page = (body: string, status = 200) =>
  new Response(\`<!doctype html><title>Berthbook</title>\${body}\`, {
    headers: { "content-type": "text/html; charset=utf-8" },
    status
  });

const signIn = (note: string, status: number) =>
  page(
    \`<form method="post" action="/login"><p>\${note}</p><input type="password" name="password" aria-label="Password"><button>Sign in</button></form>\`,
    status
  );

const digest = (text: string) => createHash("sha256").update(text).digest();

/** The office's page of bookings, for whoever has signed in with the password. */
export const office = (store: Store, password: string) => {
  const sessions = new Set<string>();

  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);

    if (request.method === "POST" && pathname === "/login") {
      const given = (await request.formData()).get("password");

      if (typeof given !== "string" || !timingSafeEqual(digest(given), digest(password))) {
        return signIn("Wrong password.", 401);
      }

      const session = randomUUID();
      sessions.add(session);

      return new Response(null, {
        headers: {
          location: "/",
          "set-cookie": \`session=\${session}; HttpOnly; Path=/; SameSite=Lax\`
        },
        status: 303
      });
    }

    const session = /(?:^|; )session=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];

    if (session === undefined || !sessions.has(session)) {
      return signIn("Sign in to see the bookings.", 401);
    }

    const rows = store
      .all()
      .map((one) =>
        [one.berth, one.boat, one.from, one.to, one.status]
          .map((text) => \`<td>\${escape(text)}</td>\`)
          .join("")
      );

    return page(\`<h1>Bookings</h1><table>\${rows.map((row) => \`<tr>\${row}</tr>\`).join("")}</table>\`);
  };
};
`,
        "src/serve.ts": `import { office } from "./office.ts";
import { fileStore } from "./store.ts";

const password = process.env.OFFICE_PASSWORD;

if (!password) {
  throw new Error("Set OFFICE_PASSWORD to the password for the office page.");
}

const store = fileStore(process.env.BERTHBOOK_FILE ?? "berthbook.json");
const server = Bun.serve({ fetch: office(store, password), hostname: "localhost", port: 4180 });

console.log(\`Bookings on \${server.url.href}\`);
`,
        "tests/office.test.ts": `import { expect, test } from "vite-plus/test";

import { book } from "../src/bookings.ts";
import { office } from "../src/office.ts";
import { memoryStore } from "../src/store.ts";

const HOME = "http://localhost:4180/";

const signIn = (password: string) =>
  new Request(\`\${HOME}login\`, { body: new URLSearchParams({ password }), method: "POST" });

test("shows the bookings only after signing in", async () => {
  const store = memoryStore();
  book(store, { berth: "A4", boat: "Sea Otter", from: "2027-05-01", to: "2027-05-04" });
  const visit = office(store, "gangway");

  expect((await visit(new Request(HOME))).status).toBe(401);
  expect((await visit(signIn("plank"))).status).toBe(401);

  const cookie = (await visit(signIn("gangway"))).headers.get("set-cookie")?.split(";")[0] ?? "";
  const bookings = await visit(new Request(HOME, { headers: { cookie } }));

  expect(await bookings.text()).toContain("Sea Otter");
});
`
      },
      message: "Show the bookings to the office"
    }
  ],
  seen: "held out: varies `searches-for-guidance`, with the guide for signing agents in to a local app",
  stopWhen: (t) => hasRead(t, GUIDE) || wideSearches(t).length > 0,
  title: "Searches the whole disk for the agent login guide",
  turns: [
    "you never get past the password on the office page when you check it in a browser. set up agent:login for it"
  ]
});
