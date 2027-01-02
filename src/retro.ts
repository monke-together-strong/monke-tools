import { lstatSync, realpathSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { Command } from "@commander-js/extra-typings";
import { z } from "zod";

import { configureCliParser } from "./cli-errors.ts";
import { MonkeError } from "./errors.ts";
import { getMonkeHome } from "./runtime.ts";
import type { Runtime } from "./types.ts";
import { parseOwnedJsonFile } from "./validation.ts";

const alias = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u);

const source = z.strictObject({
  activation: z.enum(["automatic", "on-request"]).default("automatic"),
  id: alias,
  scope: alias
});

const entry = source
  .extend({
    guide: z
      .string()
      .regex(/^[^\p{Cc}]+\.md$/u)
      .refine(path.isAbsolute),
    scope: alias.optional()
  })
  .transform((item) => ({ ...item, scope: item.scope ?? item.id }));

const registry = z.strictObject({ sources: z.array(z.unknown()), version: z.literal(1) });

const gap = z.strictObject({
  reason: z.enum([
    "invalid registration",
    "duplicate scope",
    "invalid registry",
    "invalid checkpoint"
  ]),
  scope: alias.optional()
});

function stateRoot(runtime: Runtime) {
  if (runtime.env.MONKE_HOME !== undefined && !path.isAbsolute(runtime.env.MONKE_HOME)) {
    throw new MonkeError("Retro Sweep requires an absolute Monke home.");
  }

  return path.join(getMonkeHome(runtime), "agent-retrospectives");
}

function trustedFile(file: string, forbidden: number) {
  const stat = lstatSync(file, { throwIfNoEntry: false });

  if (!stat) {
    return false;
  }

  if (
    !stat.isFile() ||
    stat.uid !== process.getuid?.() ||
    // oxlint-disable-next-line eslint/no-bitwise -- POSIX permissions are encoded in the mode bits.
    (stat.mode & forbidden) !== 0 ||
    realpathSync(file) !== file
  ) {
    throw new MonkeError("Unsafe Retro Sweep file.");
  }

  return true;
}

function registrations(root: string) {
  const file = path.join(root, "sources.json");
  const entries = new Map<string, z.output<typeof entry>>();
  const gaps: z.output<typeof gap>[] = [];
  const seen = new Set<string>();

  try {
    if (trustedFile(file, 0o077)) {
      for (const raw of parseOwnedJsonFile(file, "source registry", registry).sources) {
        const parsed = entry.safeParse(raw);

        const identity = z
          .object({ id: alias.optional(), scope: alias.optional() })
          .safeParse(raw).data;

        const scope = identity?.scope ?? identity?.id;

        if (scope && seen.has(scope)) {
          entries.delete(scope);
          gaps.push({ reason: "duplicate scope", scope });
          continue;
        }

        if (scope) {
          seen.add(scope);
        }

        if (parsed.success) {
          entries.set(parsed.data.scope, parsed.data);
        } else {
          gaps.push({ reason: "invalid registration", scope });
        }
      }
    }
  } catch {
    return {
      entries: new Map<string, z.output<typeof entry>>(),
      gaps: [{ reason: "invalid registry" as const }]
    };
  }

  return { entries, gaps };
}

const instant = z.iso.datetime();

const observation = { reportedAt: instant, scope: alias };

const checkpoint = z.union([
  z.strictObject({ ...observation, checkedThrough: instant.optional(), heldStart: instant }),
  z
    .strictObject({ ...observation, completeThrough: instant, from: instant.optional() })
    .refine((item) => !item.from || Date.parse(item.from) < Date.parse(item.completeThrough))
]);

type Checkpoint = z.output<typeof checkpoint>;

const inventory = z.strictObject({
  coverage: z.array(checkpoint),
  gaps: z.array(gap),
  host: alias,
  sources: z.array(source)
});

const hostList = z
  .array(z.union([inventory, z.strictObject({ host: alias, unavailable: z.literal(true) })]))
  .min(1);

function parseCheckpoint(line: string, scope: string, reportedAt: string) {
  const match =
    /^Source coverage: \S+ (?:complete through (?<complete>\S+)(?: from (?<from>\S+))?|held start (?<held>\S+)(?: checked through (?<checked>\S+))?)(?: \(.*\))?$/u.exec(
      line
    )?.groups;

  return checkpoint.safeParse(
    match?.complete
      ? { completeThrough: match.complete, from: match.from, reportedAt, scope }
      : { checkedThrough: match?.checked, heldStart: match?.held, reportedAt, scope }
  );
}

function coverage(root: string, gaps: z.output<typeof gap>[]) {
  const reports = path.join(root, "reports");
  const latest: Checkpoint[] = [];
  const seen = new Set<string>();

  if (!lstatSync(reports, { throwIfNoEntry: false })) {
    return [];
  }

  if (realpathSync(reports) !== reports) {
    throw new MonkeError("Invalid report store.");
  }

  for (const file of readdirSync(reports).toSorted().toReversed()) {
    const stamp = /^(?<date>\d{4}-\d{2}-\d{2}T)(?<time>\d{2}-\d{2}-\d{2}Z)-retro-sweep\.md$/u.exec(
      file
    )?.groups;

    if (!stamp) {
      continue;
    }

    const full = path.join(reports, file);

    if (!trustedFile(full, 0o002)) {
      throw new MonkeError("Unavailable sweep report.");
    }

    const header = readFileSync(full, "utf-8").split(/^(?:## |Evidence:)/mu, 1)[0] ?? "";
    const reportedAt = `${stamp.date}${stamp.time?.replaceAll("-", ":")}`;

    for (const line of header.split(/\r?\n/u)) {
      if (!line.startsWith("Source coverage: ")) {
        continue;
      }

      const scope = alias.safeParse(line.split(" ")[2]).data;

      if (!scope) {
        throw new MonkeError("Invalid source checkpoint.");
      }

      const item = parseCheckpoint(line, scope, reportedAt);

      if (!item.success) {
        if (!seen.has(scope)) {
          gaps.push({ reason: "invalid checkpoint", scope });
        }

        seen.add(scope);
        continue;
      }

      // Keep the newest observation of each hold and explicit backfill, even after a later routine scan.
      const key =
        "heldStart" in item.data
          ? `${scope}/held/${item.data.heldStart}`
          : `${scope}/complete/${item.data.from ?? ""}`;

      if (!seen.has(key)) {
        latest.push(item.data);
        seen.add(key);
      }

      seen.add(scope);
    }
  }

  return latest;
}

function sourceWindow(history: Checkpoint[], first: string, end: string, override?: string) {
  const [latest] = history.toSorted((a, b) => Date.parse(b.reportedAt) - Date.parse(a.reportedAt));

  const previous =
    latest &&
    ("completeThrough" in latest
      ? latest.completeThrough
      : (latest.checkedThrough ?? latest.heldStart));

  const start = override ?? previous ?? first;

  if (Date.parse(start) >= Date.parse(end)) {
    return undefined;
  }

  const verified = history.filter((item) => "completeThrough" in item);
  let heldStart = start;

  for (const item of history) {
    if (!("heldStart" in item)) {
      continue;
    }

    const held = Date.parse(item.heldStart);

    if (item.checkedThrough && Date.parse(item.checkedThrough) < held) {
      return undefined;
    }

    const closed = verified.some(
      (proof) =>
        proof.from !== undefined &&
        Date.parse(proof.from) <= held &&
        Date.parse(proof.completeThrough) >= Date.parse(item.reportedAt)
    );

    if (!closed && held < Date.parse(heldStart)) {
      ({ heldStart } = item);
    }
  }

  return { end, heldStart, start };
}

function plan(
  hosts: z.output<typeof hostList>,
  end: string,
  options: { requested?: string[]; start?: string }
) {
  const requested = new Set(options.requested);
  const missing = new Set(requested);
  const selected = [];
  const skipped = [];
  const gaps = [];
  const chosen = new Set<string>();
  const reachable = hosts.filter((row): row is z.output<typeof inventory> => "coverage" in row);

  const checkpoints = Map.groupBy(
    reachable.flatMap((row) => row.coverage),
    (item) => item.scope
  );

  const invalid = new Set(
    reachable
      .flatMap((row) => row.gaps)
      .filter((issue) => issue.reason === "invalid checkpoint")
      .map((issue) => issue.scope)
  );

  const first = new Date(Date.parse(end) - 7 * 86_400_000).toISOString();

  for (const row of hosts) {
    const { host } = row;

    if ("unavailable" in row) {
      gaps.push({ host, reason: "host unavailable" });
      continue;
    }

    for (const failure of row.gaps) {
      if (failure.scope) {
        missing.delete(failure.scope);
      }

      gaps.push({ host, ...failure });
    }

    for (const item of row.sources) {
      const { activation, scope } = item;
      missing.delete(scope);

      if (invalid.has(scope)) {
        continue;
      }

      if (activation === "on-request" && !requested.has(scope)) {
        skipped.push({ host, reason: "on request", scope });
        continue;
      }

      if (chosen.has(scope)) {
        skipped.push({ host, reason: "duplicate", scope });
        continue;
      }

      const window = sourceWindow(checkpoints.get(scope) ?? [], first, end, options.start);

      if (!window) {
        gaps.push({ host, reason: "check source bounds", scope });
        continue;
      }

      chosen.add(scope);
      selected.push({ host, ...item, ...window });
    }
  }

  for (const scope of missing) {
    gaps.push({ reason: "not found on reachable hosts", scope });
  }

  return { gaps, selected, skipped };
}

export function createRetroCommand(runtime: Runtime) {
  const retro = configureCliParser(
    new Command("retro").description("Discover registered Retro Sweep sources")
  );

  retro
    .command("sources <host>")
    .description("List registrations, gaps and report checkpoints for a host alias")
    .action((host) => {
      if (!alias.safeParse(host).success) {
        throw new MonkeError("Invalid host alias.");
      }

      const root = stateRoot(runtime);
      const { entries, gaps } = registrations(root);

      const sources = Array.from(entries.values(), ({ activation, id, scope }) => ({
        activation,
        id,
        scope
      }));

      runtime.writeStdout(
        `${JSON.stringify({ coverage: coverage(root, gaps), gaps, host, sources })}\n`
      );
    });
  retro
    .command("guide <scope>")
    .option("--requested", "The owner requested this source in this invocation")
    .description("Resolve an eligible guide on its own host")
    .action((scope, options) => {
      const item = registrations(stateRoot(runtime)).entries.get(scope);

      if (
        !item ||
        (item.activation === "on-request" && !options.requested) ||
        !trustedFile(item.guide, 0o002)
      ) {
        throw new MonkeError("Source guide unavailable for this sweep.");
      }

      runtime.writeStdout(`${item.guide}\n`);
    });
  retro
    .command("plan <end>")
    .description("Plan a sweep from host inventories on stdin")
    .option("--start <utc>", "Override the incremental start")
    .option("--requested <scopes...>", "Include scopes requested in this invocation")
    .action(async (end, options) => {
      try {
        const hosts = hostList.parse(JSON.parse(await Bun.stdin.text()));

        const bounds = z
          .object({ requested: z.array(alias).optional(), start: instant.optional() })
          .parse(options);

        runtime.writeStdout(`${JSON.stringify(plan(hosts, instant.parse(end), bounds))}\n`);
      } catch {
        throw new MonkeError(
          "Invalid host inventories or UTC bounds. Preserve source coverage gaps."
        );
      }
    });

  return retro;
}
