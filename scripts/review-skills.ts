#!/usr/bin/env bun
import { Command } from "@commander-js/extra-typings";

import { configureCliParser, reportCliFailure } from "../src/cli-errors.ts";
import { ThrownValueSchema } from "../src/errors.ts";
import { clearSkillReviews, reviewSkillRevisions } from "./skill-review.ts";

async function runReviewSkills() {
  const program = new Command().name("bun run skills:review");
  program
    .command("clear")
    .description("Clear saved skill reviews")
    .action(async () => {
      await clearSkillReviews();
    });
  program
    .argument("<base>")
    .argument("[head]", "Candidate Git revision", "HEAD")
    .option("--adapter <adapter>", "codiff or ms")
    .action(async (base, head, options) => {
      await reviewSkillRevisions(base, head, options);
    });
  configureCliParser(program);
  await program.parseAsync();
}

if (import.meta.main) {
  try {
    await runReviewSkills();
  } catch (cause) {
    reportCliFailure(ThrownValueSchema.parse(cause));
  }
}
