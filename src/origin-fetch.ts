import { createLogger } from "./logger.ts";
import type { Runtime } from "./types.ts";

/**
 * Limit how long SSH waits for a host to answer. A host that already did not answer gets less time,
 * but every repo still asks. Command-line options beat the user's SSH configuration, so add the
 * limit only if that sets none. A proxy can wait for a login, so it gets no limit.
 */
const BOUNDED_SSH_COMMAND = `bounded_ssh() {
  config=$(ssh -G "$@" 2>/dev/null </dev/null)
  has() { printf '%s\\n' "$config" | grep -q "$@"; }
  value() { printf '%s\\n' "$config" | sed -n "s/^$1 //p"; }
  case " $MT_SILENT_SSH_HOSTS " in
    *" $(value hostname):$(value port) "*) limit=2 ;;
    *) limit=10 ;;
  esac
  if has '^connecttimeout none$' && ! has -e '^proxycommand ' -e '^proxyjump '; then
    set -- -o ConnectTimeout=$limit "$@"
  fi
  exec ssh "$@"
}
bounded_ssh`;

const SSH_TIMEOUT_PATTERN = /^ssh: connect to host (?<host>\S+) port (?<port>\d+): .*timed out/gmu;

/**
 * The user's own SSH command keeps its limits. A submodule can configure one too, and
 * `GIT_SSH_COMMAND` would override it.
 */
const UNBOUNDED_CONFIG = String.raw`^(core\.sshcommand|ssh\.variant|submodule\..*\.(url|active))$`;

const DEFAULT_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";

export interface OriginFetcher {
  /** Fetch one ref without tags. Return whether it worked. */
  fetchRef: (cwd: string, refspec: string) => boolean;
  /** Bring origin's refs up to date. Warn and return false when that fails. */
  refresh: (cwd: string) => boolean;
}

/** Fetch origins for one command, which can need several repos from the same host. */
export function createOriginFetcher(runtime: Runtime): OriginFetcher {
  const silentHosts = new Set<string>();
  let failed = false;

  const git = (cwd: string, args: string[], env = {}) =>
    runtime.exec("git", args, { allowFailure: true, cwd, env });

  const fetch = (cwd: string, args: string[]) => {
    const { GIT_SSH, GIT_SSH_COMMAND, GIT_SSH_VARIANT } = runtime.env;

    const bounded =
      [GIT_SSH, GIT_SSH_COMMAND, GIT_SSH_VARIANT].every((value) => value === undefined) &&
      git(cwd, ["config", "--get-regexp", UNBOUNDED_CONFIG]).exitCode !== 0;

    const { exitCode, stderr } = git(
      cwd,
      ["fetch", ...args],
      bounded
        ? {
            GIT_SSH_COMMAND: BOUNDED_SSH_COMMAND,
            GIT_SSH_VARIANT: "ssh",
            MT_SILENT_SSH_HOSTS: [...silentHosts].join(" ")
          }
        : {}
    );

    if (exitCode === 0) {
      return true;
    }

    failed = true;

    if (bounded) {
      for (const { groups } of stderr.matchAll(SSH_TIMEOUT_PATTERN)) {
        silentHosts.add(`${groups?.host}:${groups?.port}`);
      }
    }

    return false;
  };

  /**
   * After a failed fetch, an outdated local config can name a repo that the Session does not need.
   * Keep its tags: one that exists only there can be the only ref to an unpushed commit.
   */
  const pruneArgs = (cwd: string) => {
    if (!failed) {
      return ["--prune"];
    }

    const refspecs = git(cwd, ["config", "--get-all", "remote.origin.fetch"]).stdout.trim();

    return [refspecs === DEFAULT_REFSPEC ? "--prune" : "--no-prune", "--no-prune-tags"];
  };

  return {
    fetchRef: (cwd, refspec) => fetch(cwd, ["--no-tags", "origin", "--end-of-options", refspec]),
    refresh(cwd) {
      const fetched = fetch(cwd, [...pruneArgs(cwd), "origin"]);

      if (!fetched && git(cwd, ["remote", "get-url", "origin"]).exitCode === 0) {
        // Git's own message can contain credentials from the URL.
        createLogger(runtime).warning(
          `Warning: could not fetch origin for ${cwd}; using its local refs, which may be out of date. Run git fetch origin there to see why.`
        );
      }

      return fetched;
    }
  };
}
