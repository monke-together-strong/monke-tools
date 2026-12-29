import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { env } from "node:process";

import { parse, stringify } from "yaml";
import { z } from "zod";

const slug = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u)
  .toLowerCase();

export const collectionRefSchema = z.strictObject({
  repo: slug,
  rev: z.string().regex(/^[a-f0-9]{40}$/u)
});

const config = z.strictObject({ collections: z.array(collectionRefSchema), version: z.literal(1) });

export type Source = z.infer<typeof collectionRefSchema>;

export const providerSchema = z.strictObject({
  baseUrl: z.url().refine((value) => {
    const url = new URL(value);

    return (
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
    );
  }),
  model: z.string().trim().min(1)
});

export class EvalError extends Error {
  override name = "EvalError";
}

export function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "protocol.allow=never",
      "-c",
      "protocol.https.allow=always",
      "-c",
      "protocol.ssh.allow=always",
      "--no-replace-objects",
      ...args
    ],
    {
      cwd,
      encoding: "utf-8",
      env: {
        ...env,
        GIT_ASKPASS: "/bin/false",
        GIT_COMMON_DIR: undefined,
        GIT_DIR: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes",
        GIT_TERMINAL_PROMPT: "0",
        GIT_WORK_TREE: undefined,
        MONKE_EVALS_API_KEY: undefined
      },
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000
    }
  );
}

function ownerOnly(mode: number) {
  // oxlint-disable-next-line no-bitwise -- mask group and other permission bits
  return (mode & 0o077) === 0;
}

export function secureDir(dir: string) {
  if (!path.isAbsolute(dir)) {
    throw new EvalError("Use an absolute path outside a checkout.");
  }

  mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = lstatSync(dir);

  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || !ownerOnly(stat.mode)) {
    throw new EvalError("Eval storage requires an owner-only directory.");
  }

  let current = realpathSync(dir);

  for (;;) {
    if (existsSync(path.join(current, ".git"))) {
      throw new EvalError("Keep eval storage outside Git.");
    }

    const parent = path.dirname(current);

    if (parent === current) {
      break;
    }

    current = parent;
  }

  return dir;
}

function location(root: string) {
  if (!git(root, "remote").split("\n").includes("origin")) {
    return;
  }

  const url = git(root, "config", "--get", "remote.origin.url").trim();

  const match =
    /^(?<prefix>https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(?<target>.+?)(?:\.git)?$/iu.exec(
      url
    );

  if (!match?.groups?.prefix) {
    return;
  }

  const target = slug.parse(match.groups.target);

  const common = realpathSync(
    git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trimEnd()
  );

  const identity = createHash("sha256")
    .update(JSON.stringify([target, common]))
    .digest("hex");

  const settings = path.join(
    env.XDG_CONFIG_HOME || path.join(homedir(), ".config"),
    "monke-evals",
    `${identity}.yaml`
  );

  return { prefix: match?.groups?.prefix, settings, target };
}

function cache(sourceRef: Source, prefix: string) {
  const { repo, rev } = sourceRef;

  const base = secureDir(
    path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "monke-evals")
  );

  const dir = path.join(base, createHash("sha256").update(`${repo}@${rev}`).digest("hex"));

  if (!existsSync(dir)) {
    using tmp = mkdtempDisposableSync(path.join(base, "fetch-"));
    git(tmp.path, "init", "--bare", "-q");

    try {
      git(
        tmp.path,
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--",
        `${prefix + repo}.git`,
        "HEAD"
      );
      git(tmp.path, "merge-base", "--is-ancestor", rev, "FETCH_HEAD");
    } catch (cause) {
      throw new EvalError(
        "Cannot fetch an approved eval revision. Check GitHub access, connectivity, and the default branch.",
        { cause }
      );
    }

    try {
      renameSync(tmp.path, dir);
    } catch (cause) {
      if (!existsSync(dir)) {
        throw cause;
      }
    }
  }

  secureDir(dir);

  return (file: string) => {
    const entry = git(dir, "--literal-pathspecs", "ls-tree", "-z", rev, "--", file);
    const blob = /^100(?:644|755) blob (?<blob>[0-9a-f]{40})\t/u.exec(entry)?.groups?.blob;

    if (!blob) {
      throw new EvalError("A required eval file is missing or unsafe.");
    }

    return git(dir, "cat-file", "blob", blob);
  };
}

const personalConfig = config.extend({ provider: providerSchema.optional() });

function teamCollections(file: string) {
  try {
    return config.parse(parse(readFileSync(file, "utf-8"))).collections;
  } catch (cause) {
    throw new EvalError(
      "Check evals.yaml for version 1 and a list of collections with repo and rev.",
      { cause }
    );
  }
}

export function loadProject(root: string) {
  const file = path.join(root, "evals.yaml");
  const context = location(root);

  if (!context) {
    if (existsSync(file)) {
      throw new EvalError("Use a GitHub origin to load shared evals.");
    }

    return;
  }

  const { prefix, settings, target } = context;

  if (existsSync(file) && (!lstatSync(file).isFile() || realpathSync(file) !== file)) {
    throw new EvalError("Expected a regular evals.yaml.");
  }

  const team = existsSync(file) ? teamCollections(file) : [];

  if (team.some((s) => s.repo.split("/")[0] !== target.split("/")[0])) {
    throw new EvalError("Shared eval collections must belong to the project owner.");
  }

  let personal: z.infer<typeof personalConfig> = { collections: [], version: 1 };

  if (existsSync(settings)) {
    secureDir(path.dirname(settings));
    const stat = lstatSync(settings);

    if (!stat.isFile() || stat.uid !== process.getuid?.() || !ownerOnly(stat.mode)) {
      throw new EvalError("Expected owner-only eval settings.");
    }

    personal = personalConfig.parse(parse(readFileSync(settings, "utf-8")));
  }

  function save(next: z.infer<typeof personalConfig>) {
    const dir = secureDir(path.dirname(settings));
    using temp = mkdtempDisposableSync(path.join(dir, "config-"));
    const filePath = path.join(temp.path, "config");
    writeFileSync(filePath, stringify(next), { mode: 0o600 });
    renameSync(filePath, settings);
  }

  return { load: (ref: Source) => cache(ref, prefix), personal, save, target, team };
}

export function changedPaths(root: string, base?: string) {
  const refs = git(
    root,
    "for-each-ref",
    "--format=%(refname)",
    "refs/remotes/origin",
    "refs/heads"
  ).split("\n");

  const ref =
    base ??
    [
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
      "refs/heads/main",
      "refs/heads/master"
    ].find((name) => refs.includes(name)) ??
    "HEAD";

  const commit = git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim();
  const from = git(root, "merge-base", commit, "HEAD").trim();

  return [
    ...git(root, "diff", "--name-only", "-z", "--no-renames", from, "--").split("\0"),
    ...git(root, "ls-files", "--others", "--exclude-standard", "-z").split("\0")
  ].filter(Boolean);
}
