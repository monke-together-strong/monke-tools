import { readFileSync } from "node:fs";

import { isNumber } from "@sindresorhus/is";
import { parseDocument } from "yaml";
import type * as z from "zod";

import { MonkeError } from "./errors.ts";

export function parseOwnedYamlFile<T extends z.ZodType>(filePath: string, schema: T) {
  return parseOwnedYamlText(readFileSync(filePath, "utf-8"), filePath, schema);
}

export function parseOwnedYamlText<T extends z.ZodType>(text: string, label: string, schema: T) {
  const document = parseDocument(text, {
    merge: false,
    strict: true,
    uniqueKeys: true
  });

  if (document.errors.length > 0) {
    const message = document.errors.map((error) => error.message).join("\n");
    throw new MonkeError(`Invalid ${label}:\n${message}`);
  }

  const value: unknown = document.toJS();

  return unwrapBoundaryResult(schema.safeParse(value), label);
}

export function parseOwnedJsonFile<T extends z.ZodType>(
  filePath: string,
  description: string,
  schema: T
) {
  const label = `${description} at ${filePath}`;
  let value: unknown;

  try {
    value = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (cause) {
    throw new MonkeError(`Invalid ${label}`, { cause });
  }

  return unwrapBoundaryResult(schema.safeParse(value), label);
}

export function unwrapBoundaryResult<T>(result: z.ZodSafeParseResult<T>, label: string) {
  if (result.success) {
    return result.data;
  }

  const message = result.error.issues
    .map((issue) => {
      const location = formatIssuePath(issue.path);

      return location ? `${location}: ${issue.message}` : issue.message;
    })
    .join("\n");

  throw new MonkeError(`Invalid ${label}:\n${message}`);
}

function formatIssuePath(issuePath: PropertyKey[]) {
  let result = "";

  for (const segment of issuePath) {
    if (isNumber(segment)) {
      result += `[${segment}]`;
    } else {
      result += result ? `.${String(segment)}` : String(segment);
    }
  }

  return result;
}
