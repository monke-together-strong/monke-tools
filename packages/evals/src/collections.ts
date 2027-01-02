import path from "node:path";
import { env } from "node:process";
import { isDeepStrictEqual } from "node:util";

import { parse } from "yaml";
import { z } from "zod";

import { localCollection } from "./local.ts";
import {
  EvalError,
  loadProject,
  collectionRefSchema,
  providerSchema,
  changedPaths,
  git
} from "./sources.ts";
import type { Source } from "./sources.ts";

const text = z.string().min(1);

const relative = text.refine(
  (value) =>
    !value.startsWith("-") &&
    !/[\\:\p{Cc}]/u.test(value) &&
    value.split("/").every((part) => !["", ".", "..", ".git"].includes(part))
);

const suiteSchema = z.strictObject({
  cases: z.array(relative).min(1),
  controls: relative.optional(),
  inputs: z.array(relative).default([]),
  name: text,
  read: relative.optional(),
  runs: z.int().positive().default(1),
  watch: z.array(text).min(1)
});

const packSchema = z.strictObject({
  provider: providerSchema.optional(),
  suites: z.array(suiteSchema).min(1),
  target: text
});

const id = z.union([z.int(), text]).transform(String);

const dataset = z.strictObject({
  evals: z.array(z.strictObject({ assertions: z.array(text).min(1), id, prompt: text })).min(1),
  skill_name: text
});

const checks = z
  .array(
    z.strictObject({
      answer: text,
      case: id,
      mustFail: z.array(z.int().positive()),
      name: text.optional()
    })
  )
  .min(1);

type Project = NonNullable<ReturnType<typeof loadProject>>;

function collection(project: Project, source: Source, pinned: boolean) {
  const { repo } = source;
  const resolved = source.rev ? { rev: source.rev } : project.latest(repo);
  const ref = { repo, rev: resolved.rev };
  const match = pinned ? undefined : localCollection(project.root, ref);
  const skipped = match === "skipped";
  const local = skipped ? undefined : match;
  const read = local?.read ?? project.load(ref);
  const pack = packSchema.parse(parse(read("pack.yaml")));

  if (pack.target.toLowerCase() !== project.target) {
    throw new EvalError("Eval collection targets a different project.");
  }

  if (pack.provider && !isDeepStrictEqual(pack.provider, project.personal.provider)) {
    throw new EvalError("Eval collection requires a different provider.");
  }

  const files = new Map<string, string>();

  const json = <T>(file: string, schema: z.ZodType<T>) => {
    const raw = read(file);
    files.set(file, raw);

    return schema.parse(JSON.parse(raw));
  };

  const suites = pack.suites.map((suite) => {
    const cases = suite.cases.flatMap((file) => json(file, dataset).evals);
    const controls = suite.controls ? json(suite.controls, checks) : [];

    if (
      new Set(cases.map((c) => c.id)).size !== cases.length ||
      controls.some(
        (check) =>
          !cases.some(
            (c) => c.id === check.case && check.mustFail.every((n) => n <= c.assertions.length)
          )
      )
    ) {
      throw new EvalError("Invalid eval case IDs or controls.");
    }

    return { ...suite, cases, controls };
  });

  const edits = local?.changed;

  const changed =
    edits &&
    pack.suites.flatMap((suite, index) =>
      edits.has("pack.yaml") ||
      suite.cases.some((file) => edits.has(file)) ||
      (suite.controls && edits.has(suite.controls))
        ? [index]
        : []
    );

  return {
    changed,
    files,
    latest: !local && "offline" in resolved ? resolved : undefined,
    pack: { ...pack, provider: project.personal.provider },
    skipped,
    suites
  };
}

function configured(root: string) {
  const project = loadProject(root);

  if (!project) {
    throw new EvalError("Use a GitHub origin to configure evals.");
  }

  return project;
}

export function addPersonal(root: string, repo: string, rev?: string) {
  const project = configured(root);
  const parsed = collectionRefSchema.safeParse({ repo, rev });

  if (!parsed.success) {
    throw new EvalError("Use owner/repo. If you pass --rev, use a full 40-character commit SHA.");
  }

  const ref = parsed.data;

  if (project.team.some((s) => s.repo === ref.repo)) {
    throw new EvalError("Team collection is already registered.");
  }

  project.update((personal) => {
    const collections = [...personal.collections.filter((s) => s.repo !== ref.repo), ref];
    loadCollections({ ...project, personal }, collections, true);

    return { ...personal, collections };
  });
}

export function removePersonal(root: string, repo: string) {
  const project = configured(root);
  project.update((personal) => {
    const collections = personal.collections.filter((s) => s.repo !== repo.toLowerCase());

    if (collections.length === personal.collections.length) {
      throw new EvalError("Personal collection is not registered.");
    }

    return { ...personal, collections };
  });
}

export function setProvider(root: string, baseUrl: string, model: string) {
  const project = configured(root);
  const provider = providerSchema.safeParse({ baseUrl, model });

  if (!provider.success) {
    throw new EvalError(
      "Set --base-url to an HTTPS or loopback HTTP URL without credentials, query, or fragment, and supply a nonempty --model."
    );
  }

  project.update((personal) => ({ ...personal, provider: provider.data }));
}

export function resolveCollections(root: string, pinned = false) {
  const project = loadProject(root);

  return project
    ? loadCollections(project, project.personal.collections, pinned || env.MTS_EVALS_PINNED === "1")
    : [];
}

function loadCollections(project: Project, personal: Source[], pinned: boolean) {
  const refs = [...project.team, ...personal];
  const packs = refs.map((ref) => collection(project, ref, pinned));
  const names = packs.flatMap((p) => p.suites.map((s) => s.name));

  if (new Set(names).size !== names.length) {
    throw new EvalError("Duplicate eval suite names across collections.");
  }

  return packs;
}

export function checkoutRoot(dir: string) {
  try {
    return git(dir, "rev-parse", "--show-toplevel").trimEnd();
  } catch (cause) {
    throw new EvalError("Use a path inside a Git checkout.", { cause });
  }
}

export function plan(
  root: string,
  scope: "affected" | "all",
  base?: string,
  pinned = false,
  suiteName?: string
) {
  const packs = resolveCollections(root, pinned);

  if (
    suiteName !== undefined &&
    !packs.some((pack) => pack.suites.some((s) => s.name === suiteName))
  ) {
    throw new EvalError("Unknown eval suite. Use the exact suite name from pack.yaml.");
  }

  const paths = scope === "affected" && packs.length ? changedPaths(root, base) : undefined;

  const skippedLocal = packs.filter((pack) => pack.skipped).length;
  const localCollections = packs.filter((pack) => pack.changed).length;
  const latest = packs.flatMap((pack) => pack.latest ?? []);
  const offline = latest.filter((source) => source.offline).length;

  const suites = packs.flatMap((pack) =>
    pack.suites.filter((s, index) => {
      if (suiteName !== undefined && s.name !== suiteName) {
        return false;
      }

      return (
        (pack.changed?.includes(index) ?? false) ||
        !paths ||
        paths.includes("evals.yaml") ||
        paths.some(
          (file) =>
            s.inputs.includes(file) ||
            file === s.read ||
            s.watch.some((pattern) => path.matchesGlob(file, pattern))
        )
      );
    })
  );

  return {
    provider: packs[0]?.pack.provider,
    suites,
    summary: {
      ...(skippedLocal ? { skippedLocal } : {}),
      ...(localCollections ? { localCollections } : {}),
      ...(latest.length ? { latest: latest.map((source) => source.rev) } : {}),
      ...(offline ? { offline } : {}),
      cases: suites.reduce((n, s) => n + s.cases.length, 0),
      repetitions: suites.reduce((n, s) => n + s.cases.length * s.runs, 0),
      suites: suites.length
    }
  };
}
