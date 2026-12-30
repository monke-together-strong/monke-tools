#!/usr/bin/env node
import { createEvalCommand, reportEvalFailure } from "./command.ts";

const io = {
  cwd: process.cwd(),
  writeStderr: (text: string) => {
    process.stderr.write(text);
  },
  writeStdout: (text: string) => {
    process.stdout.write(text);
  }
};

try {
  await createEvalCommand("mts-evals", io).parseAsync();
} catch (cause) {
  reportEvalFailure(cause, io.writeStderr);
}
