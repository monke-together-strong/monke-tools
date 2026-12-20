import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vite-plus/test";
import { parse } from "yaml";
import { array as arraySchema, looseObject, optional, string as stringSchema } from "zod";

import { createRepo, git, makeTempDir, write } from "./helpers.ts";

const workflowPath = path.resolve(import.meta.dirname, "../.github/workflows/sync-coderabbit.yaml");
const sourceRepo = "monke-together-strong/monke-tools";
const publishedSha = "a".repeat(40);
const sourceSha = "b".repeat(40);

const WorkflowSchema = looseObject({
  jobs: looseObject({
    publish: looseObject({
      steps: arraySchema(
        looseObject({ name: optional(stringSchema()), run: optional(stringSchema()) })
      )
    })
  })
});

/** The exact shell the publish job runs, so these tests exercise the workflow rather than a copy. */
function readPublishScript() {
  const workflow = WorkflowSchema.parse(parse(readFileSync(workflowPath, "utf-8")));

  const step = workflow.jobs.publish.steps.find(
    (candidate) => candidate.name === "Commit and push generated configuration"
  );

  if (step?.run === undefined) {
    throw new Error("sync-coderabbit.yaml has no 'Commit and push generated configuration' step");
  }

  return step.run;
}

function generatedConfig(sha: string) {
  return `# Generated from ${sourceRepo}@${sha}. Do not edit.\nreviews: {}\n`;
}

/**
 * Publish into a local bare "central" repository, with `gh` replaced by a stub whose compare
 * endpoint prints `compare` or, when `compare` is undefined, fails like an API error.
 */
function publish(options: { compare: string | undefined; existing: string | undefined }) {
  const root = makeTempDir("coderabbit-publish");
  const origin = path.join(root, "origin.git");
  git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);

  const seed = createRepo(path.join(root, "seed"), {
    "README.md": "Central configuration.\n",
    ...(options.existing === undefined ? {} : { ".coderabbit.yaml": options.existing })
  });

  git(seed, ["push", "--quiet", origin, "HEAD:main"]);
  const before = git(root, ["--git-dir", origin, "rev-parse", "main"]);

  const checkout = path.join(root, "coderabbit");
  git(root, ["clone", "--quiet", origin, checkout]);

  const runnerTemp = path.join(root, "runner-temp");
  write(runnerTemp, "coderabbit-generated/.coderabbit.yaml", generatedConfig(sourceSha));

  const bin = path.join(root, "bin");

  const compareBehavior =
    options.compare === undefined
      ? `echo "HTTP 403: rate limited" >&2; exit 1`
      : `printf '%s\\n' ${JSON.stringify(options.compare)}`;

  write(
    bin,
    "gh",
    `#!/bin/sh
case "$2" in
  users/*) echo 42 ;;
  repos/${sourceRepo}/compare/${publishedSha}...${sourceSha}) ${compareBehavior} ;;
  *) echo "unexpected gh $*" >&2; exit 2 ;;
esac
`
  );
  chmodSync(path.join(bin, "gh"), 0o755);

  const result = spawnSync("bash", ["-e", "-c", readPublishScript()], {
    cwd: checkout,
    encoding: "utf-8",
    env: {
      ...process.env,
      APP_SLUG: "standards-sync",
      GH_TOKEN: "destination-token",
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      RUNNER_TEMP: runnerTemp,
      SOURCE_GH_TOKEN: "source-token",
      SOURCE_REPO: sourceRepo,
      SOURCE_SHA: sourceSha
    }
  });

  const after = git(root, ["--git-dir", origin, "rev-parse", "main"]);

  const published =
    options.existing === undefined && after === before
      ? undefined
      : git(root, ["--git-dir", origin, "show", "main:.coderabbit.yaml"]);

  return { after, before, published, result };
}

describe("CodeRabbit central configuration publish", () => {
  it("publishes when this commit is newer than the published one", () => {
    const { after, before, published, result } = publish({
      compare: "ahead",
      existing: generatedConfig(publishedSha)
    });

    expect(result).toMatchObject({ status: 0 });
    expect(after).not.toBe(before);
    expect(published).toBe(generatedConfig(sourceSha).trimEnd());
  });

  it("publishes when nothing has been published yet", () => {
    const { after, before, published, result } = publish({
      compare: undefined,
      existing: undefined
    });

    expect(result).toMatchObject({ status: 0 });
    expect(after).not.toBe(before);
    expect(published).toBe(generatedConfig(sourceSha).trimEnd());
  });

  it("keeps newer standards when an older run publishes late", () => {
    const { after, before, result } = publish({
      compare: "behind",
      existing: generatedConfig(publishedSha)
    });

    expect(result).toMatchObject({ status: 0 });
    expect(result.stdout).toContain("Skipping publish");
    expect(after).toBe(before);
  });

  it("fails without publishing when the comparison API fails", () => {
    const { after, before, result } = publish({
      compare: undefined,
      existing: generatedConfig(publishedSha)
    });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Could not compare");
    expect(after).toBe(before);
  });

  it("fails without publishing when the published and source commits diverged", () => {
    const { after, before, result } = publish({
      compare: "diverged",
      existing: generatedConfig(publishedSha)
    });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("compared as 'diverged'");
    expect(after).toBe(before);
  });

  it("fails without publishing when the published header names no source commit", () => {
    const { after, before, result } = publish({
      compare: "ahead",
      existing: "# Edited by hand.\nreviews: {}\n"
    });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Refusing to publish");
    expect(after).toBe(before);
  });
});
