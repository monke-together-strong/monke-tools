import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import { EvalError, git, githubCheckout, isSensitivePath } from "./sources.ts";
import type { Revision } from "./sources.ts";

const blobEntry = /^100(?:644|755) blob (?<oid>[a-f0-9]{40})$/u;

function directory(dir: string) {
  const stat = lstatSync(dir);

  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    // oxlint-disable-next-line no-bitwise -- ordinary clones can be group writable
    stat.mode & 0o002 ||
    realpathSync(dir) !== dir
  ) {
    throw new EvalError(
      "Unsafe local eval directory. Check ownership and permissions or use --pinned."
    );
  }
}

function blobs(root: string, rev: string) {
  const files = new Map<string, string>();

  for (const entry of git(root, "ls-tree", "-rz", rev).split("\0")) {
    const [metadata, ...name] = entry.split("\t");
    const oid = metadata?.match(blobEntry)?.groups?.oid;

    if (oid) {
      files.set(name.join("\t"), oid);
    }
  }

  return files;
}

function localFiles(root: string, rev: string) {
  const baseline = blobs(root, rev);
  const allowed = new Set(git(root, "ls-files", "-co", "--exclude-standard", "-z").split("\0"));
  const changed = new Set<string>();
  const unsafeFile = "A local eval file is missing or unsafe. Check the checkout or use --pinned.";

  function checkoutFile(name: string) {
    const file = path.join(root, name);

    if (!allowed.has(name) || !lstatSync(file).isFile() || realpathSync(file) !== file) {
      throw new EvalError(unsafeFile);
    }

    return file;
  }

  // Compare the bytes we actually load. A worktree diff can invoke Git clean filters.
  function read(name: string) {
    if (isSensitivePath(name)) {
      throw new EvalError(unsafeFile);
    }

    const bytes = readFileSync(checkoutFile(name));
    const oid = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

    if (oid !== baseline.get(name)) {
      changed.add(name);
    }

    return bytes.toString("utf-8");
  }

  function clean() {
    if ([...allowed].some((name) => name !== "" && !baseline.has(name))) {
      return false;
    }

    const files = [...baseline.keys()].map(checkoutFile);
    const hashes = git(root, "hash-object", "--no-filters", "--", ...files).trimEnd();

    return hashes === [...baseline.values()].join("\n");
  }

  return { changed, clean, read };
}

function worktrees(dir: string) {
  return git(dir, "worktree", "list", "--porcelain", "-z")
    .split("\0\0")
    .filter(Boolean)
    .map((entry) => {
      const [first, ...fields] = entry.split("\0");

      if (!first?.startsWith("worktree ")) {
        throw new EvalError("Cannot identify the Git checkout.");
      }

      return {
        branch: fields
          .find((field) => field.startsWith("branch refs/heads/"))
          ?.slice("branch refs/heads/".length),
        root: first.slice("worktree ".length)
      };
    });
}

function originHead(dir: string) {
  return git(dir, "for-each-ref", "--format=%(symref)", "refs/remotes/origin/HEAD").trim();
}

function onDefault(dir: string, branch: string) {
  const remote = originHead(dir);

  return remote ? remote === `refs/remotes/origin/${branch}` : ["main", "master"].includes(branch);
}

function pair(root: string, projectSource: string, dir: string) {
  const branch = git(root, "branch", "--show-current").trimEnd();

  if (!branch) {
    return;
  }

  const trees = worktrees(dir);
  const matches = trees.filter((tree) => tree.branch === branch);

  if (matches.length > 1) {
    throw new EvalError("Multiple eval worktrees match. Resolve the duplicate or use --pinned.");
  }

  if (matches.length) {
    return matches[0];
  }

  const [evalSource] = trees;

  if (
    projectSource === root &&
    evalSource?.branch &&
    (onDefault(root, branch) || onDefault(dir, evalSource.branch))
  ) {
    return evalSource;
  }

  return undefined;
}

function contains(root: string, ancestor: string, descendant: string) {
  try {
    git(root, "merge-base", "--is-ancestor", ancestor, descendant);

    return true;
  } catch (cause) {
    if (cause instanceof Error && "status" in cause && cause.status === 1) {
      return false;
    }

    throw cause;
  }
}

function revision(root: string, rev: string) {
  const head = git(root, "rev-parse", "HEAD").trim();
  const known = head === rev || git(root, "rev-parse", `--disambiguate=${rev}`).trim() === rev;

  if (head === rev || (known && contains(root, rev, head))) {
    return localFiles(root, rev);
  }

  const upstream = originHead(root);

  const outdated = known
    ? contains(root, head, rev) ||
      git(root, "rev-parse", "HEAD^{tree}").trim() ===
        git(root, "rev-parse", `${rev}^{tree}`).trim()
    : Boolean(upstream) && contains(root, head, upstream);

  if (outdated && localFiles(root, head).clean()) {
    return;
  }

  throw new EvalError(
    "Update the local eval checkout to include the registered or latest commit, or use --pinned."
  );
}

export function localCollection(root: string, ref: Revision) {
  const projectSource = worktrees(root)[0]?.root;

  if (!projectSource) {
    return;
  }

  const dir = path.join(path.dirname(projectSource), path.basename(ref.repo));

  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    return;
  }

  directory(path.dirname(dir));
  directory(dir);

  const dotGit = path.join(dir, ".git");

  if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) {
    return;
  }

  directory(dotGit);

  const clone = githubCheckout(dir);

  if (clone?.target !== ref.repo) {
    return;
  }

  if (
    clone.common !== dotGit ||
    dir === projectSource ||
    git(dir, "rev-parse", "--show-toplevel").trimEnd() !== dir
  ) {
    throw new EvalError("Invalid local eval checkout. Check the clone or use --pinned.");
  }

  const selected = pair(root, projectSource, dir);

  if (!selected) {
    return "skipped";
  }

  const checkout = selected.root;

  directory(checkout);

  const identity = githubCheckout(checkout);

  if (
    identity?.target !== ref.repo ||
    identity.common !== clone.common ||
    git(checkout, "rev-parse", "--show-toplevel").trimEnd() !== checkout ||
    git(checkout, "branch", "--show-current").trimEnd() !== selected.branch
  ) {
    throw new EvalError("Invalid local eval worktree. Check the checkout or use --pinned.");
  }

  return revision(checkout, ref.rev);
}
