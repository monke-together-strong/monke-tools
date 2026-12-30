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
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { env } from "node:process";
import { isDeepStrictEqual } from "node:util";

import { parse, stringify } from "yaml";
import { z } from "zod";

const slug = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/u)
  .toLowerCase();

export const collectionRefSchema = z.strictObject({
  repo: slug,
  rev: z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .optional()
});

const config = z.strictObject({ collections: z.array(collectionRefSchema), version: z.literal(1) });

export type Source = z.infer<typeof collectionRefSchema>;

export type Revision = Source & { rev: string };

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
        GIT_NO_LAZY_FETCH: "1",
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
    const dotGit = path.join(current, ".git");

    // Tools can leave non-repository .git directories without HEAD. Linked worktrees use a .git file.
    if (
      statSync(dotGit, { throwIfNoEntry: false })?.isFile() ||
      existsSync(path.join(dotGit, "HEAD"))
    ) {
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

export function isSensitivePath(name: string) {
  return /(?:^|\/)(?:\.git(?:\/|$)|\.env(?:\.|$))|\.(?:key|pem)$/iu.test(name);
}

export function githubCheckout(root: string) {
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

  return { common, prefix: match?.groups?.prefix, settings, target };
}

function cacheRoot() {
  return secureDir(path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), "monke-evals"));
}

function cache(sourceRef: Revision, prefix: string) {
  const { repo, rev } = sourceRef;
  const base = cacheRoot();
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

/** Resolve the default branch now, or use the last commit fetched when GitHub is unavailable. */
function latestRevision(repo: string, prefix: string) {
  const base = cacheRoot();
  const last = path.join(base, `${createHash("sha256").update(repo).digest("hex")}.head`);

  try {
    const [rev] = git(base, "ls-remote", "--exit-code", "--", `${prefix + repo}.git`, "HEAD").split(
      "\t"
    );

    if (!rev) {
      throw new EvalError("Missing default branch.");
    }

    // Record only a commit that is cached, so it can be read offline.
    cache({ repo, rev }, prefix);
    using tmp = mkdtempDisposableSync(path.join(base, "head-"));
    const next = path.join(tmp.path, "head");
    writeFileSync(next, rev, { mode: 0o600 });
    renameSync(next, last);

    return { offline: false, rev };
  } catch (cause) {
    if (!existsSync(last)) {
      throw new EvalError(
        "Cannot fetch the latest evals. Check GitHub access, connectivity, and the default branch.",
        { cause }
      );
    }

    return { offline: true, rev: readFileSync(last, "utf-8") };
  }
}

const personalConfig = config.extend({ provider: providerSchema.optional() });

type Personal = z.infer<typeof personalConfig>;

function readPersonal(settings: string): Personal {
  if (!existsSync(settings)) {
    return { collections: [], version: 1 };
  }

  secureDir(path.dirname(settings));
  const stat = lstatSync(settings);

  if (!stat.isFile() || stat.uid !== process.getuid?.() || !ownerOnly(stat.mode)) {
    throw new EvalError("Expected owner-only eval settings.");
  }

  return personalConfig.parse(parse(readFileSync(settings, "utf-8")));
}

function teamCollections(file: string) {
  try {
    return config.parse(parse(readFileSync(file, "utf-8"))).collections;
  } catch (cause) {
    throw new EvalError(
      "Check evals.yaml for version 1 and a list of collections with repo and an optional rev.",
      { cause }
    );
  }
}

export function loadProject(root: string) {
  const file = path.join(root, "evals.yaml");
  const context = githubCheckout(root);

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

  const personal = readPersonal(settings);

  function update(change: (current: Personal) => Personal) {
    secureDir(path.dirname(settings));
    const lock = `${settings}.lock`;
    let current = personal;

    // Run change before locking so network fetches do not block other edits.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const next = change(current);

      try {
        writeFileSync(lock, "", { flag: "wx", mode: 0o600 });
      } catch (cause) {
        throw new EvalError(
          "Cannot lock personal eval settings. Check permissions and retry after other edits finish.",
          { cause }
        );
      }

      let committed = false;

      try {
        const latest = readPersonal(settings);

        if (isDeepStrictEqual(current, latest)) {
          writeFileSync(lock, stringify(next));
          renameSync(lock, settings);
          committed = true;

          return;
        }

        current = latest;
      } finally {
        if (!committed) {
          unlinkSync(lock);
        }
      }
    }

    throw new EvalError("Personal eval settings changed during this command. Retry the edit.");
  }

  return {
    latest: (repo: string) => latestRevision(repo, prefix),
    load: (ref: Revision) => cache(ref, prefix),
    personal,
    root,
    target,
    team,
    update
  };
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
